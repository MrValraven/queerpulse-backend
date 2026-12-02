import {
  LandingCopy,
  LandingMemberCopy,
  LandingSection,
} from './entities/landing-feature.entity';
import { landingError } from './landing-errors';

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;

/** Longest kicker line a gathering or story feature may carry. The homepage
 *  renders it in the small uppercase line above the card title, so it has to
 *  stay short enough to read as a label. Mirrored by the admin form's
 *  `LANDING_KICKER_MAX_LENGTH`. */
export const LANDING_KICKER_MAX_LENGTH = 80;

/** Longest homepage-only subtitle a member slot may carry in place of the
 *  member's profile tagline. Mirrored by the admin editor's draft rules. */
export const LANDING_SUBTITLE_MAX_LENGTH = 120;

/** Longest member quote (ENG-715). The homepage shows it as a pull quote on
 *  the faces mosaic, so it stays a short spoken line. */
export const LANDING_QUOTE_MAX_LENGTH = 280;

/** Longest changemaker cause line, the same 120 the changemaker record's own
 *  `cause` takes (`CreateChangemakerDto`). */
export const LANDING_CAUSE_MAX_LENGTH = 120;

/** Longest changemaker or community blurb. The longest seeded homepage blurb
 *  is about 170 characters; 280 leaves room and keeps the card height. */
export const LANDING_BLURB_MAX_LENGTH = 280;

/** Most tags a changemaker slot carries, and the longest one. The card
 *  shows its tags as one row of chips. */
export const LANDING_TAGS_MAX_COUNT = 5;
export const LANDING_TAG_MAX_LENGTH = 40;

/** Refuses `value` when it is longer than `maxLength`, naming the field. */
function assertWithinLength(
  field: string,
  value: string,
  maxLength: number,
): void {
  if (value.length > maxLength) {
    throw landingError(
      'LANDING_COPY_TOO_LONG',
      { field, maxLength },
      `The ${field} must be ${maxLength} characters or fewer.`,
    );
  }
}

/**
 * Validates and normalizes the admin-authored `copy` payload for a landing
 * feature, per its section's required shape. Unknown keys are stripped, and
 * so is every server-managed member field (`LANDING_MEMBER_SERVER_FIELDS`):
 * a member copy comes back as its text fields alone, and the caller carries
 * the stored photo fields over. Throws `landingError(...)` (a
 * `BadRequestException`) when a required field is missing or a line is too
 * long. Every public text field has a cap (ENG-715): the kicker and the
 * subtitle keep their own codes, every other field answers
 * `LANDING_COPY_TOO_LONG` with the field name.
 */
export function validateLandingCopy(
  section: LandingSection,
  copy: unknown,
): LandingCopy {
  const source = (copy ?? {}) as Record<string, unknown>;

  if (section === LandingSection.Member) {
    if (!isNonEmptyString(source.quote)) {
      throw landingError('landing_quote_required');
    }
    const quote = source.quote.trim();
    assertWithinLength('quote', quote, LANDING_QUOTE_MAX_LENGTH);
    const memberCopy: LandingMemberCopy = { quote };
    // Empty or absent drops the key, so the homepage uses the profile tagline.
    if (isNonEmptyString(source.subtitle)) {
      const subtitle = source.subtitle.trim();
      if (subtitle.length > LANDING_SUBTITLE_MAX_LENGTH) {
        throw landingError('landing_subtitle_too_long');
      }
      memberCopy.subtitle = subtitle;
    }
    return memberCopy;
  }

  if (section === LandingSection.Changemaker) {
    if (!isNonEmptyString(source.cause) || !isNonEmptyString(source.blurb)) {
      throw landingError('landing_changemaker_copy_required');
    }
    const cause = source.cause.trim();
    assertWithinLength('cause', cause, LANDING_CAUSE_MAX_LENGTH);
    const blurb = source.blurb.trim();
    assertWithinLength('blurb', blurb, LANDING_BLURB_MAX_LENGTH);
    const tags = Array.isArray(source.tags)
      ? source.tags.filter(isNonEmptyString).map((tag) => tag.trim())
      : undefined;
    if (tags && tags.length > LANDING_TAGS_MAX_COUNT) {
      throw landingError(
        'LANDING_COPY_TOO_MANY_TAGS',
        { field: 'tags', maxCount: LANDING_TAGS_MAX_COUNT },
        `A changemaker slot takes at most ${LANDING_TAGS_MAX_COUNT} tags.`,
      );
    }
    for (const tag of tags ?? []) {
      assertWithinLength('tag', tag, LANDING_TAG_MAX_LENGTH);
    }
    return {
      cause,
      blurb,
      ...(tags && tags.length ? { tags } : {}),
    };
  }

  if (
    section === LandingSection.Gathering ||
    section === LandingSection.Story
  ) {
    if (!isNonEmptyString(source.blurb)) return {};
    const blurb = source.blurb.trim();
    if (blurb.length > LANDING_KICKER_MAX_LENGTH) {
      throw landingError('landing_kicker_too_long');
    }
    return { blurb };
  }

  // Community: blurb optional.
  if (!isNonEmptyString(source.blurb)) return {};
  const communityBlurb = source.blurb.trim();
  assertWithinLength('blurb', communityBlurb, LANDING_BLURB_MAX_LENGTH);
  return { blurb: communityBlurb };
}
