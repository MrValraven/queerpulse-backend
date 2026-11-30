import { NotFoundException } from '@nestjs/common';
import {
  CINEMA_AUDIT_ACTIONS,
  CINEMA_ERROR_CODES,
  CINEMA_FORMATS,
  CINEMA_HUB_TIMEZONE,
  CINEMA_IDENTITY_TAGS,
  CINEMA_MADE_BY_VALUES,
  CINEMA_MOODS,
  CINEMA_TERMS_VERSION_CURRENT,
  captionBaseLanguage,
  cinemaError,
  identityTagsForMadeBy,
  isCinemaFormat,
  isCinemaMadeBy,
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

  it('lists the 51 contract error codes plus the three this plan adds (D4, D20)', () => {
    expect(CINEMA_ERROR_CODES).toHaveLength(54);
    expect(CINEMA_ERROR_CODES).toEqual(
      expect.arrayContaining([
        'cinema_takedown_report_mismatch',
        'cinema_takedown_report_not_open',
        'cinema_captions_file_missing',
      ]),
    );
    expect(cinemaError('cinema_captions_file_missing').getStatus()).toBe(422);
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
