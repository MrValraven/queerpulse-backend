import { toImageUrl } from '../common/image-url';
import { toVisibleAvatarUrl } from '../common/member-ref';
import {
  MemberPhotoFraming,
  normalizeMemberPhotoFraming,
  photoFramingBeside,
} from '../profiles/member-photo-framing';
import {
  LANDING_MEMBER_SERVER_FIELDS,
  LandingMemberCopy,
} from './entities/landing-feature.entity';
import type { AdminLandingMemberOverridesDTO } from './landing-response';

/**
 * Pure helpers behind a member slot's homepage overrides: the subtitle that
 * stands in for the profile tagline, and the landing photo with its framing
 * that stands in for the profile avatar. The member's own profile is only
 * ever read here.
 */

/** The profile fields the overrides fall back to and gate on. */
export interface LandingMemberProfileSource {
  tagline: string | null;
  /** The stored avatar value: a storage key or an external URL. */
  avatarUrl: string | null;
  photoVisible: boolean;
}

type LandingMemberServerField = (typeof LANDING_MEMBER_SERVER_FIELDS)[number];

export type LandingMemberServerFields = Pick<
  LandingMemberCopy,
  LandingMemberServerField
>;

/** The text an admin read emits for a member slot: the quote and the
 *  subtitle override, and only those two fields. */
export function memberTextCopy(copy: LandingMemberCopy): {
  quote: string;
  subtitle?: string;
} {
  return {
    quote: copy.quote,
    ...(copy.subtitle ? { subtitle: copy.subtitle } : {}),
  };
}

/** The server-managed photo fields the stored copy holds, and nothing else. */
export function serverPhotoFields(
  copy: LandingMemberCopy,
): LandingMemberServerFields {
  const fields: LandingMemberServerFields = {};
  if (copy.photoKey !== undefined) fields.photoKey = copy.photoKey;
  if (copy.photoConsentedAt !== undefined) {
    fields.photoConsentedAt = copy.photoConsentedAt;
  }
  if (copy.photoConsentedBy !== undefined) {
    fields.photoConsentedBy = copy.photoConsentedBy;
  }
  if (copy.photoFraming !== undefined) fields.photoFraming = copy.photoFraming;
  if (copy.photoFramedKey !== undefined) {
    fields.photoFramedKey = copy.photoFramedKey;
  }
  return fields;
}

/** The stored framing while it was made on the photo the slot shows now
 *  (the landing photo, else the profile's stored avatar). A framing made on
 *  a photo that has since changed answers null. */
export function effectiveFraming(
  copy: LandingMemberCopy,
  profileAvatarValue: string | null,
): MemberPhotoFraming | null {
  if (!copy.photoFraming || !copy.photoFramedKey) return null;
  const shownPhotoValue = copy.photoKey ?? profileAvatarValue;
  return copy.photoFramedKey === shownPhotoValue ? copy.photoFraming : null;
}

/**
 * The photo a member slot renders. With "Show your photo" off every value is
 * null, the landing photo included. Otherwise the landing photo wins over the
 * profile avatar, and the framing rides only beside an emitted avatar.
 */
export function resolveMemberPhoto(
  copy: LandingMemberCopy,
  profile: LandingMemberProfileSource,
): {
  avatarUrl: string | null;
  landingPhotoUrl: string | null;
  photoFraming: MemberPhotoFraming | null;
} {
  if (!profile.photoVisible) {
    return { avatarUrl: null, landingPhotoUrl: null, photoFraming: null };
  }
  // The scoped key's two segments are random, so it names nobody and
  // `toImageUrl` is the public form (the SEC-04 rule for such keys).
  const landingPhotoUrl = toImageUrl(copy.photoKey);
  const avatarUrl = landingPhotoUrl ?? toImageUrl(profile.avatarUrl);
  return {
    avatarUrl,
    landingPhotoUrl,
    photoFraming: photoFramingBeside(
      avatarUrl,
      effectiveFraming(copy, profile.avatarUrl),
    ),
  };
}

/**
 * The override state the admin editor renders a member slot with.
 * `isMemberEligible` is the live eligibility of the featured member: the
 * files route serves a homepage-landing copy only while the member is
 * eligible (consent given, open, unpaused, active account), so while they are
 * not, `landingPhotoUrl` is null, and so is a framing made on that photo.
 * The profile avatar has its own serving rules and keeps its URL.
 */
export function toAdminMemberOverrides(
  copy: LandingMemberCopy,
  profile: LandingMemberProfileSource,
  isMemberEligible: boolean,
): AdminLandingMemberOverridesDTO {
  const resolvedPhoto = resolveMemberPhoto(copy, profile);
  const isLandingPhotoServed = isMemberEligible || !copy.photoKey;
  return {
    profileTagline: profile.tagline,
    profileAvatarUrl: toVisibleAvatarUrl(profile),
    isProfilePhotoHidden: !profile.photoVisible,
    subtitle: copy.subtitle ?? null,
    hasLandingPhoto: Boolean(copy.photoKey),
    landingPhotoUrl: isLandingPhotoServed
      ? resolvedPhoto.landingPhotoUrl
      : null,
    photoFraming: isLandingPhotoServed ? resolvedPhoto.photoFraming : null,
  };
}

export type LandingMemberPhotoChange =
  | { kind: 'replace'; key: string; staffUserId: string; now: Date }
  | { kind: 'clear' };

export interface NextMemberCopyInput {
  /** Validated text fields; absent keeps the stored text. */
  text?: { quote: string; subtitle?: string };
  /** Absent keeps the stored photo. */
  photo?: LandingMemberPhotoChange;
  /** Absent keeps the stored framing (reset when the photo changes); null
   *  clears it; an object stores it on the photo the slot shows. */
  framing?: MemberPhotoFraming | null;
  /** The profile's stored avatar value, the photo shown without a landing
   *  photo. */
  profileAvatarValue: string | null;
}

/**
 * The member copy a PATCH stores: the validated text (or the stored text),
 * the stored server fields carried over, then the photo change, then the
 * framing change. A framing is stored with the photo value it was made on,
 * so it stops rendering the moment that photo changes. A framing sent while
 * no photo is shown at all has nothing to sit on and is dropped.
 */
export function nextMemberCopy(
  current: LandingMemberCopy,
  input: NextMemberCopyInput,
): LandingMemberCopy {
  const text = input.text ?? memberTextCopy(current);
  const next: LandingMemberCopy = {
    quote: text.quote,
    ...(text.subtitle ? { subtitle: text.subtitle } : {}),
    ...serverPhotoFields(current),
  };

  if (input.photo?.kind === 'replace') {
    next.photoKey = input.photo.key;
    next.photoConsentedAt = input.photo.now.toISOString();
    next.photoConsentedBy = input.photo.staffUserId;
  } else if (input.photo?.kind === 'clear') {
    delete next.photoKey;
    delete next.photoConsentedAt;
    delete next.photoConsentedBy;
  }
  const hasPhotoChanged = next.photoKey !== current.photoKey;

  if (
    input.framing === null ||
    (input.framing === undefined && hasPhotoChanged)
  ) {
    delete next.photoFraming;
    delete next.photoFramedKey;
  } else if (input.framing) {
    const framedPhotoValue = next.photoKey ?? input.profileAvatarValue;
    if (framedPhotoValue) {
      next.photoFraming = normalizeMemberPhotoFraming(input.framing);
      next.photoFramedKey = framedPhotoValue;
    } else {
      delete next.photoFraming;
      delete next.photoFramedKey;
    }
  }
  return next;
}
