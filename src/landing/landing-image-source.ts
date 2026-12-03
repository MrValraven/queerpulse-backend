import {
  storageKeyFromAbsoluteFilesUrl,
  toImageUrl,
} from '../common/image-url';
import { isAllowedExternalImage } from '../common/validators/is-image-reference.decorator';
import { toBareKey } from '../storage/bare-key';
import { isStorageKey } from '../storage/storage-key';
import {
  LandingSlotImageFields,
  LANDING_SLOT_IMAGE_SERVER_FIELDS,
} from './entities/landing-feature.entity';

/**
 * Pure helpers behind the homepage's own image copies. A stored image value
 * (a profile avatar, a community or gathering cover, a story hero) is a
 * member storage key, an absolute `/files/` URL of one, or an external URL.
 * The public homepage never emits a member storage key: it emits a
 * homepage-landing copy of it, or an external URL on an allowed host as it
 * is, and nothing for any other value.
 */

/** What a stored image value is, as the homepage reads it. */
export type HomepageImageSource =
  | { kind: 'storage-key'; key: string }
  | { kind: 'external'; url: string }
  | { kind: 'none' };

/** Reads a stored image value. A storage key in its bare, `/files/` or
 *  absolute `/files/` form is a key; an `https://` URL on an allowed host is
 *  external; anything else (null, empty, `http://`, a foreign host) is none. */
export function homepageImageSourceOf(
  storedValue: string | null | undefined,
): HomepageImageSource {
  if (!storedValue) {
    return { kind: 'none' };
  }
  const key =
    storageKeyFromAbsoluteFilesUrl(storedValue) ?? toBareKey(storedValue);
  if (isStorageKey(key)) {
    return { kind: 'storage-key', key };
  }
  if (isAllowedExternalImage(storedValue)) {
    return { kind: 'external', url: storedValue };
  }
  return { kind: 'none' };
}

/** The stored value itself when it is an external URL on an allowed host,
 *  which the homepage emits as it is; null for every other value. */
export function externalImageUrlOf(
  storedValue: string | null | undefined,
): string | null {
  const source = homepageImageSourceOf(storedValue);
  return source.kind === 'external' ? source.url : null;
}

/**
 * The outcome of copying a stored image value to a homepage-landing key.
 * `copied` carries the fresh key. `no-copy` means no copy can ever be made
 * of this value (none stored, an external URL, a value that is no storage
 * key, an object that is gone, a kind the bucket helper refuses), so the
 * slot records the value and stops trying until it changes. `failed` means
 * the copy may work on a later try (a bucket or network error), so the slot
 * records nothing and the sync tries again.
 */
export type HomepageImageCopyResult =
  { kind: 'copied'; key: string } | { kind: 'no-copy' } | { kind: 'failed' };

/** The fresh key a copy result carries, else null. */
export function copiedKeyOf(
  result: HomepageImageCopyResult | null,
): string | null {
  return result?.kind === 'copied' ? result.key : null;
}

/** What a community, gathering or story slot's image copy needs. */
export type LandingSlotImagePlan = 'keep' | 'refresh' | 'clear';

/**
 * `keep` while the slot recorded the target's current stored value (with or
 * without a copy), or when the target stores nothing and the slot holds
 * nothing. `clear` when the target stores nothing any more and the slot still
 * holds image fields. `refresh` otherwise: a new or changed cover.
 */
export function planLandingSlotImage(
  copy: LandingSlotImageFields,
  liveSourceValue: string | null | undefined,
): LandingSlotImagePlan {
  if (!liveSourceValue) {
    const hasImageFields =
      copy.imageKey !== undefined || copy.imageSourceKey !== undefined;
    return hasImageFields ? 'clear' : 'keep';
  }
  return copy.imageSourceKey === liveSourceValue ? 'keep' : 'refresh';
}

/** The copy with every server image field removed. */
export function withoutSlotImageFields<CopyShape extends object>(
  copy: CopyShape,
): Omit<CopyShape, keyof LandingSlotImageFields> {
  const next = { ...copy } as unknown as Record<string, unknown>;
  for (const field of LANDING_SLOT_IMAGE_SERVER_FIELDS) {
    delete next[field];
  }
  return next as unknown as Omit<CopyShape, keyof LandingSlotImageFields>;
}

/** The server image fields the stored copy holds, and nothing else. */
export function slotImageFieldsOf(
  copy: LandingSlotImageFields,
): LandingSlotImageFields {
  const fields: LandingSlotImageFields = {};
  if (copy.imageKey !== undefined) fields.imageKey = copy.imageKey;
  if (copy.imageSourceKey !== undefined) {
    fields.imageSourceKey = copy.imageSourceKey;
  }
  return fields;
}

/**
 * The image fields after a copy attempt of `liveSourceValue`: a fresh copy is
 * stored with its source; a value no copy can be made of is recorded alone
 * so the sync stops retrying it; a failed attempt (or no value at all)
 * leaves no image fields, so the sync tries again when there is a value.
 */
export function slotImageFieldsAfterCopy(
  result: HomepageImageCopyResult,
  liveSourceValue: string | null | undefined,
): LandingSlotImageFields {
  if (!liveSourceValue || result.kind === 'failed') {
    return {};
  }
  if (result.kind === 'copied') {
    return { imageKey: result.key, imageSourceKey: liveSourceValue };
  }
  return { imageSourceKey: liveSourceValue };
}

/**
 * The cover a public community, gathering or story card renders: the slot's
 * homepage-landing copy while the target still stores the value it was made
 * from, else the live value when it is an external URL on an allowed host,
 * else null. The target's own storage key never reaches the homepage.
 */
export function landingSlotImageUrl(
  copy: LandingSlotImageFields,
  liveSourceValue: string | null | undefined,
): string | null {
  if (
    copy.imageKey &&
    liveSourceValue &&
    copy.imageSourceKey === liveSourceValue
  ) {
    return toImageUrl(copy.imageKey);
  }
  return externalImageUrlOf(liveSourceValue);
}
