import { BadRequestException, HttpException } from '@nestjs/common';
import { LandingSection } from './entities/landing-feature.entity';
import {
  LANDING_KICKER_MAX_LENGTH,
  LANDING_SUBTITLE_MAX_LENGTH,
  validateLandingCopy,
} from './landing-copy.validator';

/** Runs `run`, expects it to throw a `BadRequestException`, and returns the
 *  reason code its body carries. */
function refusalCode(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(BadRequestException);
    return ((error as HttpException).getResponse() as { code?: unknown }).code;
  }
  throw new Error('Expected validateLandingCopy to throw');
}

describe('validateLandingCopy', () => {
  it('accepts a member quote and strips unknown keys', () => {
    expect(
      validateLandingCopy(LandingSection.Member, {
        quote: 'Real words',
        junk: 1,
      }),
    ).toEqual({ quote: 'Real words' });
  });

  it('rejects a member copy with no quote', () => {
    expect(
      refusalCode(() => validateLandingCopy(LandingSection.Member, {})),
    ).toBe('landing_quote_required');
  });

  it('keeps a trimmed member subtitle', () => {
    expect(
      validateLandingCopy(LandingSection.Member, {
        quote: 'Real words',
        subtitle: '  Poet and dinner host  ',
      }),
    ).toEqual({ quote: 'Real words', subtitle: 'Poet and dinner host' });
  });

  it('drops an empty subtitle', () => {
    expect(
      validateLandingCopy(LandingSection.Member, {
        quote: 'Real words',
        subtitle: '   ',
      }),
    ).toEqual({ quote: 'Real words' });
  });

  it('refuses a 121-character subtitle with landing_subtitle_too_long', () => {
    expect(LANDING_SUBTITLE_MAX_LENGTH).toBe(120);
    expect(
      refusalCode(() =>
        validateLandingCopy(LandingSection.Member, {
          quote: 'Real words',
          subtitle: 'x'.repeat(LANDING_SUBTITLE_MAX_LENGTH + 1),
        }),
      ),
    ).toBe('landing_subtitle_too_long');
  });

  it('strips photoKey and photoFraming from a member copy', () => {
    expect(
      validateLandingCopy(LandingSection.Member, {
        quote: 'Real words',
        photoKey:
          'homepage-landing/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222.webp',
        photoConsentedAt: '2026-12-01T00:00:00.000Z',
        photoConsentedBy: 'staff-id',
        photoFraming: { focusX: 0.2, focusY: 0.3, zoom: 2 },
        photoFramedKey: 'avatars/whatever.webp',
      }),
    ).toEqual({ quote: 'Real words' });
  });

  it('requires cause and blurb for a changemaker', () => {
    expect(
      refusalCode(() =>
        validateLandingCopy(LandingSection.Changemaker, { cause: 'x' }),
      ),
    ).toBe('landing_changemaker_copy_required');
    expect(
      validateLandingCopy(LandingSection.Changemaker, {
        cause: 'x',
        blurb: 'y',
        tags: ['a'],
      }),
    ).toEqual({ cause: 'x', blurb: 'y', tags: ['a'] });
  });

  it('accepts an optional short kicker for a gathering and a story', () => {
    expect(validateLandingCopy(LandingSection.Gathering, {})).toEqual({});
    expect(
      validateLandingCopy(LandingSection.Story, {
        blurb: '  Editor pick  ',
        junk: 1,
      }),
    ).toEqual({ blurb: 'Editor pick' });
  });

  it('rejects a gathering kicker longer than the cap', () => {
    expect(
      refusalCode(() =>
        validateLandingCopy(LandingSection.Gathering, {
          blurb: 'x'.repeat(LANDING_KICKER_MAX_LENGTH + 1),
        }),
      ),
    ).toBe('landing_kicker_too_long');
  });

  it('allows an empty community blurb (optional)', () => {
    expect(validateLandingCopy(LandingSection.Community, {})).toEqual({});
  });
});
