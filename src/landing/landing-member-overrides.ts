import { toImageUrl } from '../common/image-url';
import { shownAvatarValue, toVisibleAvatarUrl } from '../common/member-ref';
import {
  MemberPhotoFraming,
  normalizeMemberPhotoFraming,
  photoFramingBeside,
} from '../profiles/member-photo-framing';
import {
  LANDING_MEMBER_SERVER_FIELDS,
  LandingMemberCopy,
  LandingMemberPhotoSource,
} from './entities/landing-feature.entity';
import {
  externalImageUrlOf,
  HomepageImageCopyResult,
} from './landing-image-source';
import type { AdminLandingMemberOverridesDTO } from './landing-response';

/**
 * Pure helpers behind a member slot's homepage overrides: the subtitle that
 * stands in for the profile tagline, and the homepage photo with its framing.
 * The member's own profile is only ever read here.
 *
 * The homepage photo is the slot's homepage-landing copy (a staff upload, or
 * a copy of the avatar made when staff activated the slot), or the member's
 * external avatar URL as it is. The profile's stored avatar key is never
 * emitted on the public homepage.
 */

/** The profile fields the overrides read and gate on. */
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
  const fields: Record<string, unknown> = {};
  const storedCopy = copy as unknown as Record<string, unknown>;
  for (const field of LANDING_MEMBER_SERVER_FIELDS) {
    if (storedCopy[field] !== undefined) fields[field] = storedCopy[field];
  }
  return fields;
}

/** The copy with every server-managed photo field removed. */
function withoutPhotoFields(copy: LandingMemberCopy): LandingMemberCopy {
  const next = { ...copy } as unknown as Record<string, unknown>;
  for (const field of LANDING_MEMBER_SERVER_FIELDS) {
    delete next[field];
  }
  return next as unknown as LandingMemberCopy;
}

/** A stored `photoKey` is a staff upload when the slot says so, or when it
 *  was saved before `photoSource` existed. */
export function isStaffPhoto(copy: LandingMemberCopy): boolean {
  return (
    copy.photoSource === 'staff' ||
    (copy.photoSource === undefined && copy.photoKey !== undefined)
  );
}

/** Where the slot's photo comes from, as the admin editor shows it: a staff
 *  upload, or the member's own profile photo. */
export function memberPhotoSourceOf(
  copy: LandingMemberCopy,
): LandingMemberPhotoSource {
  return isStaffPhoto(copy) ? 'staff' : 'avatar';
}

/** The homepage-landing key the slot may show now: a staff upload, or an
 *  avatar copy while the profile still stores the value it was copied from
 *  (the files route applies the same rule). Null otherwise. */
export function servedPhotoKeyOf(
  copy: LandingMemberCopy,
  profileAvatarValue: string | null,
): string | null {
  if (!copy.photoKey) return null;
  if (isStaffPhoto(copy)) return copy.photoKey;
  return copy.photoSourceKey !== undefined &&
    copy.photoSourceKey === profileAvatarValue
    ? copy.photoKey
    : null;
}

/** The stored value of the photo the slot shows: its served homepage-landing
 *  key, else the member's avatar when that is an external URL, else null. */
export function shownPhotoValueOf(
  copy: LandingMemberCopy,
  profileAvatarValue: string | null,
): string | null {
  return (
    servedPhotoKeyOf(copy, profileAvatarValue) ??
    externalImageUrlOf(profileAvatarValue)
  );
}

/** The stored framing while it was made on the photo the slot shows now. A
 *  framing made on a photo that has since changed answers null. */
export function effectiveFraming(
  copy: LandingMemberCopy,
  profileAvatarValue: string | null,
): MemberPhotoFraming | null {
  if (!copy.photoFraming || !copy.photoFramedKey) return null;
  const shownPhotoValue = shownPhotoValueOf(copy, profileAvatarValue);
  return copy.photoFramedKey === shownPhotoValue ? copy.photoFraming : null;
}

/**
 * The photo a member slot renders. With "Show your photo" off every value is
 * null. Otherwise the slot's homepage-landing copy, else an external avatar
 * URL as it is, else null: the profile's private avatar key is never a
 * fallback. The framing rides only beside an emitted photo.
 */
export function resolveMemberPhoto(
  copy: LandingMemberCopy,
  profile: LandingMemberProfileSource,
): {
  avatarUrl: string | null;
  landingPhotoUrl: string | null;
  photoFraming: MemberPhotoFraming | null;
} {
  // The slot's photo is the member's face whichever value it comes from, so
  // the shared photo gate reads it under the member's own toggle: a hidden
  // photo gives `null` here, and every value below follows as `null`.
  const shownPhotoValue = shownAvatarValue({
    avatarUrl: shownPhotoValueOf(copy, profile.avatarUrl),
    photoVisible: profile.photoVisible,
  });
  // The scoped key's two segments are random, so it names nobody and
  // `toImageUrl` is the public form (the SEC-04 rule for such keys). An
  // external URL passes `toImageUrl` unchanged.
  const avatarUrl = toImageUrl(shownPhotoValue);
  return {
    avatarUrl,
    landingPhotoUrl: avatarUrl,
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
 * `profileAvatarUrl` is for staff alone and has its own serving rules.
 */
export function toAdminMemberOverrides(
  copy: LandingMemberCopy,
  profile: LandingMemberProfileSource,
  isMemberEligible: boolean,
): AdminLandingMemberOverridesDTO {
  const resolvedPhoto = resolveMemberPhoto(copy, profile);
  const isLandingPhotoServed =
    isMemberEligible || !servedPhotoKeyOf(copy, profile.avatarUrl);
  return {
    profileTagline: profile.tagline,
    profileAvatarUrl: toVisibleAvatarUrl(profile),
    isProfilePhotoHidden: !profile.photoVisible,
    subtitle: copy.subtitle ?? null,
    hasLandingPhoto: Boolean(copy.photoKey),
    photoSource: memberPhotoSourceOf(copy),
    landingPhotoUrl: isLandingPhotoServed
      ? resolvedPhoto.landingPhotoUrl
      : null,
    photoFraming: isLandingPhotoServed ? resolvedPhoto.photoFraming : null,
  };
}

/** What a member slot's avatar-sourced photo needs. */
export type MemberAvatarPhotoPlan = 'keep' | 'refresh' | 'clear';

/**
 * `keep` for a staff photo, for an avatar-sourced slot that recorded the
 * profile's current avatar value, and for a slot with no photo fields while
 * the profile has no avatar. `clear` when the profile has no avatar any more
 * and the slot still holds avatar fields. `refresh` otherwise: a slot that
 * never had a photo, or an avatar the member has since changed.
 */
export function planMemberAvatarPhoto(
  copy: LandingMemberCopy,
  profileAvatarValue: string | null,
): MemberAvatarPhotoPlan {
  if (isStaffPhoto(copy)) return 'keep';
  if (!profileAvatarValue) {
    const hasPhotoFields =
      copy.photoKey !== undefined ||
      copy.photoSource !== undefined ||
      copy.photoSourceKey !== undefined;
    return hasPhotoFields ? 'clear' : 'keep';
  }
  return copy.photoSource === 'avatar' &&
    copy.photoSourceKey === profileAvatarValue
    ? 'keep'
    : 'refresh';
}

/** The outcome of copying the featured member's avatar for their slot. */
export interface LandingAvatarPhoto {
  /** The copy attempt; null when the profile has no avatar to copy. */
  copyResult: HomepageImageCopyResult | null;
  /** The profile's stored avatar value the attempt read. */
  sourceValue: string | null;
  /** The profile's own framing, carried onto the copy. */
  profileFraming: MemberPhotoFraming | null;
  /** The staff member whose activation made the copy, stamped as the
   *  consent of record. Absent for a copy the sync made. */
  consent?: { staffUserId: string; now: Date };
}

/**
 * The member copy with its photo following the profile avatar: every photo
 * field is replaced. A fresh copy is stored with its source value; a value no
 * copy can be made of (an external avatar included) is recorded alone, so
 * the external URL renders and the sync stops retrying; a failed attempt, or
 * no avatar at all, leaves no photo fields, so the sync tries again. The
 * framing is the slot's own when it was made on the same avatar bytes, else
 * the profile's framing, placed on the photo the slot now shows.
 */
export function withAvatarPhoto(
  current: LandingMemberCopy,
  avatarPhoto: LandingAvatarPhoto,
): LandingMemberCopy {
  const next = withoutPhotoFields(current);
  const { copyResult, sourceValue } = avatarPhoto;
  if (!sourceValue || !copyResult || copyResult.kind === 'failed') {
    return next;
  }
  next.photoSource = 'avatar';
  next.photoSourceKey = sourceValue;
  if (copyResult.kind === 'copied') {
    next.photoKey = copyResult.key;
    if (avatarPhoto.consent) {
      next.photoConsentedAt = avatarPhoto.consent.now.toISOString();
      next.photoConsentedBy = avatarPhoto.consent.staffUserId;
    }
  }
  const framedPhotoValue = next.photoKey ?? externalImageUrlOf(sourceValue);
  const isSlotFramingOnSameAvatar =
    current.photoFraming !== undefined &&
    (current.photoFramedKey === sourceValue ||
      (current.photoSource === 'avatar' &&
        current.photoSourceKey === sourceValue &&
        current.photoFramedKey === current.photoKey));
  const framing = isSlotFramingOnSameAvatar
    ? (current.photoFraming ?? null)
    : avatarPhoto.profileFraming;
  if (framedPhotoValue && framing) {
    next.photoFraming = framing;
    next.photoFramedKey = framedPhotoValue;
  }
  return next;
}

export type LandingMemberPhotoChange =
  | { kind: 'replace'; key: string; staffUserId: string; now: Date }
  | { kind: 'avatar'; avatarPhoto: LandingAvatarPhoto };

export interface NextMemberCopyInput {
  /** Validated text fields; absent keeps the stored text. */
  text?: { quote: string; subtitle?: string };
  /** Absent keeps the stored photo. `replace` stores a staff upload copy;
   *  `avatar` makes the slot follow the member's profile photo. */
  photo?: LandingMemberPhotoChange;
  /** Absent keeps the stored framing (reset when a staff photo replaces the
   *  photo); null clears it; an object stores it on the photo the slot
   *  shows. */
  framing?: MemberPhotoFraming | null;
  /** The profile's stored avatar value. */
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
  let next: LandingMemberCopy = {
    quote: text.quote,
    ...(text.subtitle ? { subtitle: text.subtitle } : {}),
    ...serverPhotoFields(current),
  };

  if (input.photo?.kind === 'replace') {
    next.photoKey = input.photo.key;
    next.photoSource = 'staff';
    delete next.photoSourceKey;
    next.photoConsentedAt = input.photo.now.toISOString();
    next.photoConsentedBy = input.photo.staffUserId;
  } else if (input.photo?.kind === 'avatar') {
    next = withAvatarPhoto(next, input.photo.avatarPhoto);
  }
  const hasPhotoChanged = next.photoKey !== current.photoKey;
  // An avatar change places its own framing (`withAvatarPhoto`).
  const shouldResetFraming =
    input.framing === null ||
    (input.framing === undefined &&
      hasPhotoChanged &&
      input.photo?.kind !== 'avatar');

  if (shouldResetFraming) {
    delete next.photoFraming;
    delete next.photoFramedKey;
  } else if (input.framing) {
    const framedPhotoValue = shownPhotoValueOf(next, input.profileAvatarValue);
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
