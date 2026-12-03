import { storageKeyFromAbsoluteFilesUrl } from '../common/image-url';
import { isAllowedExternalImage } from '../common/validators/is-image-reference.decorator';
import { toBareKey } from '../storage/bare-key';
import {
  isHomepageLandingScopedKey,
  isPersonaScopedExtension,
  isPublicCopyKey,
  isStudioLandingScopedKey,
  parseStorageKey,
} from '../storage/storage-key';

/**
 * What a raw image column value means for a public copy:
 * - `external`: an allowed external `https://` image (a Google avatar, an
 *   Unsplash photo). It is already public and is emitted as it is.
 * - `storage`: one of our storage keys, which a public surface may show only
 *   through a copy. `storageKey` is its bare form.
 * - `unusable`: anything else (an empty value, a message or row reference, a
 *   key that is already a scoped copy, a session-restricted kind whose bytes
 *   may never land under a public prefix, a key with no image extension, a
 *   disallowed URL). Shown as nothing.
 */
export type PublicCopySource =
  | { kind: 'external'; url: string }
  | { kind: 'storage'; storageKey: string }
  | { kind: 'unusable' };

/**
 * Reads a raw column value. An absolute `/files/` URL under any origin (a
 * legacy row) and the `/files/<key>` form both resolve to the bare key; a
 * signed-out-readable scoped copy is never copied again.
 */
export function readPublicCopySource(
  sourceValue: string | null | undefined,
): PublicCopySource {
  if (!sourceValue) {
    return { kind: 'unusable' };
  }
  const storageKey =
    storageKeyFromAbsoluteFilesUrl(sourceValue) ?? toBareKey(sourceValue);
  const kindSpec = parseStorageKey(storageKey);
  if (kindSpec !== null) {
    if (
      kindSpec.requiresSession ||
      !isPersonaScopedExtension(
        storageKey.slice(storageKey.lastIndexOf('.')),
      ) ||
      isPublicCopyKey(storageKey) ||
      isHomepageLandingScopedKey(storageKey) ||
      isStudioLandingScopedKey(storageKey)
    ) {
      return { kind: 'unusable' };
    }
    return { kind: 'storage', storageKey };
  }
  if (isAllowedExternalImage(sourceValue)) {
    return { kind: 'external', url: sourceValue };
  }
  return { kind: 'unusable' };
}

/** The row a target already holds, as far as the copy decision needs it. */
export interface ExistingPublicCopy {
  publicKey: string;
  sourceKey: string;
}

/**
 * What to do for one target given its current column value and the copy it
 * already holds:
 * - `external`: emit the external URL, no copy needed (a held copy is stale);
 * - `unusable`: emit nothing (a held copy is stale);
 * - `current`: the held copy was made from this exact value, emit it;
 * - `missing`: no copy yet, make one;
 * - `stale`: the held copy was made from another value, make a new one.
 */
export type PublicCopyDecision =
  'external' | 'unusable' | 'current' | 'missing' | 'stale';

export function decidePublicCopy(
  sourceValue: string | null | undefined,
  existing: ExistingPublicCopy | null,
): PublicCopyDecision {
  const source = readPublicCopySource(sourceValue);
  if (source.kind === 'external') {
    return 'external';
  }
  if (source.kind === 'unusable') {
    return 'unusable';
  }
  if (existing === null) {
    return 'missing';
  }
  return existing.sourceKey === sourceValue ? 'current' : 'stale';
}
