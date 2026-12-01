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
