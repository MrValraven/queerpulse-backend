import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import {
  isHomepageLandingScopedKey,
  isPersonaScopedExtension,
  parseStorageKey,
  storageKeyOwnerId,
} from '../storage/storage-key';
import { StorageService } from '../storage/storage.service';
import { UPLOAD_KIND_SPECS } from '../storage/upload-kinds';
import { landingError } from './landing-errors';
import {
  HomepageImageCopyResult,
  homepageImageSourceOf,
} from './landing-image-source';

/**
 * The storage side of a member slot's homepage photo, modelled on the private
 * helpers of `AdminStudioLandingPhotosService`.
 *
 * A photo arrives as the staff member's own `work-image` upload, whose key
 * names them. It is stored as a homepage-landing scoped copy
 * (`homepage-landing/<uuid>/<uuid><ext>`), so the copy names nobody: copy
 * first, then write the row. `GET /files/*` serves the copy only while a
 * member slot stores it for a member who shows their photo, so a copy whose
 * write rolled back is never served and the orphan sweep reclaims it with
 * the original upload. A replaced or cleared copy goes after the write
 * commits, best effort, and the sweep reclaims it when that fails.
 *
 * The same copy is made of the featured member's own avatar when staff
 * activate a slot with no staff photo (`copyAvatar`), and of a community,
 * gathering or story cover when its slot is created (`copySlotImage`), so
 * the public homepage never names a member's private storage key.
 */
@Injectable()
export class LandingMemberPhotoService {
  private readonly logger = new Logger(LandingMemberPhotoService.name);

  constructor(private readonly storage: StorageService) {}

  /** Refuses a photo without the consent tick, and a key that is not the
   *  caller's own work-image upload with an image extension (their other
   *  uploads, such as a message image, an avatar or a PDF, answer not yours
   *  as well). */
  assertOwnUpload(
    staffUserId: string,
    imageKey: string,
    hasConsent: boolean,
  ): void {
    if (hasConsent !== true) {
      throw landingError('landing_photo_consent_required');
    }
    const extension = imageKey.slice(imageKey.lastIndexOf('.'));
    const isOwnWorkImage =
      storageKeyOwnerId(imageKey) === staffUserId &&
      parseStorageKey(imageKey) === UPLOAD_KIND_SPECS['work-image'] &&
      isPersonaScopedExtension(extension);
    if (!isOwnWorkImage) {
      throw landingError('landing_photo_not_yours');
    }
  }

  /** The staff member's own upload becomes a fresh homepage-landing copy. A
   *  missing source answers `landing_photo_upload_missing`; a key the bucket
   *  helper refuses as `Invalid storage key` answers `landing_photo_not_yours`,
   *  so every refusal carries a landing code. */
  async copyUpload(imageKey: string): Promise<string> {
    try {
      return await this.storage.copyObjectToHomepageLandingScope(imageKey);
    } catch (error) {
      if (StorageService.isMissingObjectError(error)) {
        throw landingError('landing_photo_upload_missing');
      }
      if (error instanceof BadRequestException) {
        throw landingError('landing_photo_not_yours');
      }
      throw error;
    }
  }

  /** The featured member's stored avatar value becomes a fresh
   *  homepage-landing copy. An external avatar (a Google photo) needs none:
   *  the homepage emits that URL as it is. Best effort, see `copyImage`. */
  copyAvatar(
    storedAvatarValue: string | null | undefined,
  ): Promise<HomepageImageCopyResult> {
    return this.copyImage(storedAvatarValue, 'avatar');
  }

  /** A community, gathering or story cover becomes a fresh homepage-landing
   *  copy. Best effort, see `copyImage`. */
  copySlotImage(
    storedValue: string | null | undefined,
  ): Promise<HomepageImageCopyResult> {
    return this.copyImage(storedValue, 'cover');
  }

  /**
   * Copies a stored image value under the homepage-landing prefix. The value
   * is read in any stored form (bare key, `/files/<key>`, absolute `/files/`
   * URL). `no-copy` for a value with nothing to copy (none, external, no
   * storage key), a missing object, or a key the bucket helper refuses (a
   * session-gated kind, a scoped copy); `failed` for any other error, so the
   * caller saves without a copy and the sync tries again. Never throws; the
   * log line names the reason and no key.
   */
  private async copyImage(
    storedValue: string | null | undefined,
    imageRole: 'avatar' | 'cover',
  ): Promise<HomepageImageCopyResult> {
    const source = homepageImageSourceOf(storedValue);
    if (source.kind !== 'storage-key') {
      return { kind: 'no-copy' };
    }
    try {
      const key = await this.storage.copyObjectToHomepageLandingScope(
        source.key,
      );
      return { kind: 'copied', key };
    } catch (error) {
      if (StorageService.isMissingObjectError(error)) {
        this.logger.warn(
          `No homepage copy of a slot ${imageRole}: the source object is missing`,
        );
        return { kind: 'no-copy' };
      }
      if (error instanceof BadRequestException) {
        this.logger.warn(
          `No homepage copy of a slot ${imageRole}: its storage kind may not be copied to the homepage`,
        );
        return { kind: 'no-copy' };
      }
      this.logger.error(
        `Could not copy a slot ${imageRole} to the homepage, the sync tries again: ${error instanceof Error ? error.name : 'unknown error'}`,
      );
      return { kind: 'failed' };
    }
  }

  /** A copy minted for a write that did not commit is named by no row. The
   *  files route never served it; this reclaims it now. Best effort, logged. */
  async discardUnusedCopy(freshCopyKey: string | null): Promise<void> {
    if (freshCopyKey === null) {
      return;
    }
    try {
      await this.storage.deleteObjectByKey(freshCopyKey);
    } catch (error) {
      this.logger.error(
        `Could not delete the photo copy of a failed homepage slot write: ${String(error)}`,
      );
    }
  }

  /** A homepage-landing copy belongs to one slot, so the one a save replaced
   *  or cleared, or a slot delete removed, can go. Any other key (a profile
   *  avatar, say) is left alone. A failure is logged: the files route
   *  stopped serving it at commit. */
  async deleteLandingCopy(
    previousKey: string | null | undefined,
  ): Promise<void> {
    if (!previousKey || !isHomepageLandingScopedKey(previousKey)) {
      return;
    }
    try {
      await this.storage.deleteObjectByKey(previousKey);
    } catch (error) {
      this.logger.error(
        `Could not delete a homepage slot photo copy: ${String(error)}`,
      );
    }
  }
}
