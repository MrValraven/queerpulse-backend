import {
  LISTING_PHOTO_ZOOM_MAX,
  normalizePhotoFraming,
  type ListingPhotoFraming,
} from '../listings/listing-photo-gallery';

/**
 * Where a member's profile photo is centred inside the tall portrait frame and
 * how far it is zoomed in. It is the same shape as a listing photo's framing:
 * focus is a 0..1 fraction of the photo, zoom is 1..`MEMBER_PHOTO_ZOOM_MAX`.
 *
 * Privacy rule: framing rides only next to an avatar a payload actually emits.
 * Every read surface passes its already-rendered avatar URL through
 * `photoFramingBeside`, so a hidden or refused photo never carries a framing.
 */
export type MemberPhotoFraming = ListingPhotoFraming;

/** The largest zoom a member photo may be framed at, shared with listings. */
export const MEMBER_PHOTO_ZOOM_MAX = LISTING_PHOTO_ZOOM_MAX;

/**
 * An explicit centre at 1x. Unlike a listing, a member's centre is stored as
 * given and never nulled, because the unframed portrait renders at 50% 30% and
 * a stored centre must not jump there.
 */
export const CENTRED_MEMBER_PHOTO_FRAMING: MemberPhotoFraming = Object.freeze({
  focusX: 0.5,
  focusY: 0.5,
  zoom: 1,
});

/**
 * Reduces a submitted framing to the stored form: focus clamped to 0..1, zoom
 * clamped to 1..3, every value rounded to four decimals. The listing helper
 * answers `null` for a centred 1x framing, so that case falls back to the
 * explicit centre. Always returns a fresh object.
 */
export function normalizeMemberPhotoFraming(
  input: MemberPhotoFraming,
): MemberPhotoFraming {
  return normalizePhotoFraming(input) ?? { ...CENTRED_MEMBER_PHOTO_FRAMING };
}

/** True when both framings hold the same three values, whatever the key order. */
export function isSameMemberPhotoFraming(
  first: MemberPhotoFraming,
  second: MemberPhotoFraming | null | undefined,
): boolean {
  if (!second) return false;
  return (
    first.focusX === second.focusX &&
    first.focusY === second.focusY &&
    first.zoom === second.zoom
  );
}

/**
 * The single read-side gate: the stored framing when the payload emits an
 * avatar, `null` when the avatar is withheld, refused or absent, and `null`
 * for a photo that was never framed.
 */
export function photoFramingBeside(
  renderedAvatarUrl: string | null,
  storedFraming: MemberPhotoFraming | null | undefined,
): MemberPhotoFraming | null {
  return renderedAvatarUrl ? (storedFraming ?? null) : null;
}

/** Codes the framing route answers with, beside the message. */
export const MEMBER_PHOTO_FRAMING_ERROR_CODE = {
  PROFILE_NOT_FOUND: 'PROFILE_NOT_FOUND',
  NO_PHOTO: 'PHOTO_FRAMING_NO_PHOTO',
  PHOTO_CHANGED: 'PHOTO_FRAMING_PHOTO_CHANGED',
} as const;
