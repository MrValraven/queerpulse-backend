import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsObject,
  IsOptional,
  ValidateNested,
} from 'class-validator';
import { ListingPhotoFramingDto } from '../../listings/dto/update-listing-photo-framing.dto';
import { LandingFeaturePhotoDto } from './landing-feature-photo.dto';

export class UpdateLandingFeatureDto {
  // Re-validated per the feature's existing section by `validateLandingCopy`
  // in `LandingService` when present, since a PATCH cannot change `section`.
  // Text fields only: every server-managed member field is stripped there.
  @IsOptional()
  @IsObject()
  copy?: Record<string, unknown>;

  @IsOptional()
  @IsBoolean()
  active?: boolean;

  /** Member slots only. Absent: keep. null: use a fresh copy of the
   *  member's own profile photo as the homepage photo. Object: replace it
   *  with a copy of the caller's own upload. */
  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => LandingFeaturePhotoDto)
  photo?: LandingFeaturePhotoDto | null;

  /** Member slots only. Absent: keep (reset to null when `photo` changes).
   *  null: clear. Object: store, clamped like a profile framing. */
  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => ListingPhotoFramingDto)
  photoFraming?: ListingPhotoFramingDto | null;
}
