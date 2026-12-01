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

/**
 * Validates and normalizes the admin-authored `copy` payload for a landing
 * feature, per its section's required shape. Unknown keys are stripped, and
 * so is every server-managed member field (`LANDING_MEMBER_SERVER_FIELDS`):
 * a member copy comes back as its text fields alone, and the caller carries
 * the stored photo fields over. Throws `landingError(...)` (a
 * `BadRequestException`) when a required field is missing or a line is too
 * long.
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
    const memberCopy: LandingMemberCopy = { quote: source.quote.trim() };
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
    const tags = Array.isArray(source.tags)
      ? source.tags.filter(isNonEmptyString)
      : undefined;
    return {
      cause: source.cause.trim(),
      blurb: source.blurb.trim(),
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
  return isNonEmptyString(source.blurb) ? { blurb: source.blurb.trim() } : {};
}
