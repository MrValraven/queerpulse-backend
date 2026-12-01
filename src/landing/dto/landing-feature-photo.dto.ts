import { IsBoolean, IsNotEmpty } from 'class-validator';
import { IsImageReference } from '../../common/validators/is-image-reference.decorator';

/**
 * A replacement homepage photo for a member slot: the staff member's own
 * `work-image` upload and the consent tick. The service refuses a key that
 * is not the caller's own work image, refuses `consent !== true`, and stores
 * a fresh homepage-landing scoped copy of the upload in the slot.
 */
export class LandingFeaturePhotoDto {
  /** The caller's own work-image upload key. */
  @IsNotEmpty()
  @IsImageReference()
  imageKey!: string;

  /** The person pictured agreed to this photo on the homepage. Must be true. */
  @IsBoolean()
  consent!: boolean;
}
