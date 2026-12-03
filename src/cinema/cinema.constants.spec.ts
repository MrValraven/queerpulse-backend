import { NotFoundException } from '@nestjs/common';
import {
  CINEMA_AUDIT_ACTIONS,
  CINEMA_ERROR_CODES,
  CINEMA_FILM_DELIVERIES,
  CINEMA_FORMATS,
  CINEMA_HUB_TIMEZONE,
  CINEMA_IDENTITY_TAGS,
  CINEMA_LANDING_JOIN_SOURCE,
  CINEMA_LIMITS,
  CINEMA_MADE_BY_VALUES,
  CINEMA_MOODS,
  CINEMA_SUBMISSION_VIDEO_STATUSES,
  CINEMA_TERMS_VERSION_CURRENT,
  CINEMA_VIDEO_FAILURE_REASONS,
  captionBaseLanguage,
  cinemaError,
  identityTagsForMadeBy,
  isCinemaFormat,
  isCinemaMadeBy,
  isCinemaVideoFailureReason,
} from './cinema.constants';
import { CINEMA_TERMS, currentCinemaTerms } from './cinema-terms';

const DASH_PATTERN = new RegExp('[\\u2013\\u2014]');

describe('cinema constants', () => {
  it('spells the vocabularies exactly as the contract', () => {
    expect(CINEMA_FORMATS).toEqual([
      'narrative',
      'documentary',
      'experimental',
      'animation',
      'essay',
      'hybrid',
    ]);
    expect(CINEMA_IDENTITY_TAGS).toEqual([
      'lesbian',
      'gay',
      'bi',
      'trans-woman',
      'trans-man',
      'non-binary',
      'queer',
      'intersex',
      'asexual',
    ]);
    expect(CINEMA_MADE_BY_VALUES).toEqual([
      'trans',
      'lesbian',
      'gay',
      'bi',
      'non-binary',
      'queer',
      'intersex',
      'asexual',
      'members',
    ]);
    expect(CINEMA_MOODS).toEqual([
      'slow',
      'tender',
      'political',
      'funny',
      'healing',
      'joyful',
    ]);
    expect(CINEMA_TERMS_VERSION_CURRENT).toBe('cinema-screening-2026-11');
    expect(CINEMA_HUB_TIMEZONE).toBe('Europe/Lisbon');
  });

  it('groups trans-woman and trans-man under trans and keeps members out of the tag union', () => {
    expect(identityTagsForMadeBy(['trans', 'members'])).toEqual({
      tags: ['trans-woman', 'trans-man'],
      includesMembers: true,
    });
    expect(identityTagsForMadeBy(['lesbian', 'trans', 'lesbian'])).toEqual({
      tags: ['lesbian', 'trans-woman', 'trans-man'],
      includesMembers: false,
    });
  });

  it('guards vocabulary values', () => {
    expect(isCinemaFormat('hybrid')).toBe(true);
    expect(isCinemaFormat('series')).toBe(false);
    expect(isCinemaMadeBy('members')).toBe(true);
    expect(isCinemaMadeBy('men')).toBe(false);
  });

  it('maps every error code to its contract status', () => {
    expect(cinemaError('cinema_access_required').getStatus()).toBe(403);
    expect(cinemaError('cinema_title_not_found')).toBeInstanceOf(
      NotFoundException,
    );
    expect(cinemaError('cinema_mux_unavailable').getStatus()).toBe(502);
    expect(cinemaError('cinema_progress_beyond_duration').getStatus()).toBe(
      422,
    );
    expect(cinemaError('cinema_submission_limit').getResponse()).toEqual({
      statusCode: 409,
      code: 'cinema_submission_limit',
      message: expect.any(String),
    });
  });

  it('lists all 71 error codes: the v1 contract codes, the plan additions (D4, D20), the 12 follow-up codes (C5), the self-review refusal (SEC-145), the required submission persona and the no-picture film file', () => {
    expect(CINEMA_ERROR_CODES).toHaveLength(71);
    expect(CINEMA_ERROR_CODES).toEqual(
      expect.arrayContaining([
        'cinema_takedown_report_mismatch',
        'cinema_takedown_report_not_open',
        'cinema_captions_file_missing',
        'cinema_submission_self_review',
        'cinema_submission_persona_required',
        'cinema_video_no_picture',
      ]),
    );
    expect(cinemaError('cinema_captions_file_missing').getStatus()).toBe(422);
    expect(cinemaError('cinema_submission_persona_required').getStatus()).toBe(
      422,
    );
    expect(cinemaError('cinema_submission_self_review').getStatus()).toBe(403);
  });

  it('spells the follow-up vocabularies exactly as the contract', () => {
    expect(CINEMA_SUBMISSION_VIDEO_STATUSES).toEqual([
      'none',
      'awaiting_upload',
      'processing',
      'ready',
      'failed',
    ]);
    expect(CINEMA_FILM_DELIVERIES).toEqual(['upload', 'link']);
    expect(CINEMA_VIDEO_FAILURE_REASONS).toEqual([
      'cinema_video_too_long',
      'cinema_video_upload_expired',
      'cinema_video_upload_failed',
      'cinema_video_processing_failed',
      'cinema_video_no_picture',
    ]);
    expect(CINEMA_LANDING_JOIN_SOURCE).toBe('cinema_landing');
  });

  it('sets the follow-up limits', () => {
    expect(CINEMA_LIMITS).toMatchObject({
      submissionVideoMaxBytes: 21474836480,
      submissionVideoMaxDurationSeconds: 14400,
      submissionVideoUploadTimeoutSeconds: 86400,
      submissionVideoUploadExpiryMs: 86400000,
      submissionVideoStuckAfterMs: 900000,
      feedNewFilmsMax: 6,
      personaFilmsMax: 200,
    });
    expect(CINEMA_LIMITS.submissionVideoMaxBytes).toBe(20 * 1024 ** 3);
  });

  it.each([
    ['cinema_screener_url_required', 422],
    ['cinema_video_wrong_type', 422],
    ['cinema_video_too_large', 422],
    ['cinema_video_too_long', 422],
    ['cinema_video_no_picture', 422],
    ['cinema_video_upload_expired', 409],
    ['cinema_video_upload_failed', 409],
    ['cinema_video_processing_failed', 409],
    ['cinema_submission_video_locked', 409],
    ['cinema_submission_video_processing', 409],
    ['cinema_submission_file_needs_draft', 409],
    ['cinema_submission_no_film', 409],
    ['cinema_submission_video_not_ready', 409],
  ] as const)('answers %s with HTTP %i', (code, status) => {
    expect(cinemaError(code).getStatus()).toBe(status);
    expect(cinemaError(code).getResponse()).toMatchObject({
      code,
      statusCode: status,
    });
  });

  it('makes every stored failure reason a Cinema error code', () => {
    for (const reason of CINEMA_VIDEO_FAILURE_REASONS) {
      expect(CINEMA_ERROR_CODES).toContain(reason);
    }
    expect(isCinemaVideoFailureReason('cinema_video_too_long')).toBe(true);
    expect(isCinemaVideoFailureReason('cinema_video_no_picture')).toBe(true);
    expect(isCinemaVideoFailureReason('cinema_video_too_large')).toBe(false);
    expect(isCinemaVideoFailureReason(null)).toBe(false);
  });

  it('keeps the v1 codes this build reuses', () => {
    for (const code of [
      'cinema_access_required',
      'cinema_submission_not_found',
      'cinema_submission_not_open',
      'cinema_upload_already_processing',
      'cinema_mux_unavailable',
    ]) {
      expect(CINEMA_ERROR_CODES).toContain(code);
    }
  });

  it('keeps every message free of dashes', () => {
    for (const code of CINEMA_ERROR_CODES) {
      expect(
        (cinemaError(code).getResponse() as { message: string }).message,
      ).not.toMatch(DASH_PATTERN);
    }
  });

  it('holds the 39 contract audit actions', () => {
    expect(Object.values(CINEMA_AUDIT_ACTIONS)).toHaveLength(39);
    expect(CINEMA_AUDIT_ACTIONS.titleTakenDown).toBe('cinema_title_taken_down');
    expect(CINEMA_AUDIT_ACTIONS.accessRequestDismissed).toBe(
      'cinema_access_request_dismissed',
    );
  });

  it('reads the caption base language', () => {
    expect(captionBaseLanguage('pt-BR')).toBe('pt');
    expect(captionBaseLanguage('en')).toBe('en');
  });

  it('serves the current terms verbatim', () => {
    expect(currentCinemaTerms()).toEqual({
      version: 'cinema-screening-2026-11',
      text: CINEMA_TERMS['cinema-screening-2026-11']!.text,
      effectiveFrom: '2026-11-29',
    });
    expect(currentCinemaTerms().text).not.toMatch(DASH_PATTERN);
  });
});
