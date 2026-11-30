import { Type } from 'class-transformer';
import {
  IsNotEmpty,
  IsObject,
  IsString,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { ListingPhotoFramingDto } from '../../listings/dto/update-listing-photo-framing.dto';

/**
 * Body of `PATCH /profiles/me/photo-framing`: where the member's own photo is
 * framed on the tall portrait that the directory card and the feed card show.
 *
 * `avatarUrl` is the photo the member framed. The service compares it against
 * the stored avatar and never stores it, which is why it skips
 * `@IsImageReference`: a legacy external avatar on a host outside the
 * allowlist still has to be comparable. The upload interceptor collapses a
 * `/files` URL to the bare storage key before validation, so the comparison
 * runs on the key.
 *
 * The framing values only have to be finite numbers here. The ranges (focus 0
 * to 1, zoom 1 to the maximum) are clamped by the service, so a drag that
 * overshoots the edge by a few pixels still saves.
 */
export class UpdateMemberPhotoFramingDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(2048)
  avatarUrl!: string;

  @IsObject()
  @ValidateNested()
  @Type(() => ListingPhotoFramingDto)
  framing!: ListingPhotoFramingDto;
}
