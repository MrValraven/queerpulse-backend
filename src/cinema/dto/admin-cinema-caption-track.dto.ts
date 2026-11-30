import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsString,
  Matches,
  MaxLength,
  MinLength,
  ValidateIf,
} from 'class-validator';
import {
  CINEMA_CAPTION_LANGUAGE_PATTERN,
  CINEMA_LIMITS,
} from '../cinema.constants';

const VTT_KEY_MAX_LENGTH = 512;

const trimStringValue = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim() : value;

/** `@ValidateIf` helper for PATCH fields that refuse null. */
const isPresentValue = (_body: object, value: unknown): boolean =>
  value !== undefined;

/** `POST /admin/cinema/titles/:id/caption-tracks`. `vttKey` is a
 *  `cinema-captions` upload key from the maintainer's own presign. */
export class CreateCinemaCaptionTrackDto {
  @IsString()
  @Matches(CINEMA_CAPTION_LANGUAGE_PATTERN)
  language!: string;

  @Transform(trimStringValue)
  @IsString()
  @MinLength(1)
  @MaxLength(CINEMA_LIMITS.captionLabelMaxLength)
  label!: string;

  @IsBoolean()
  isClosedCaptions!: boolean;

  @IsString()
  @MaxLength(VTT_KEY_MAX_LENGTH)
  vttKey!: string;
}

/** `PATCH /admin/cinema/caption-tracks/:trackId`: an absent field stays. */
export class UpdateCinemaCaptionTrackDto {
  @ValidateIf(isPresentValue)
  @Transform(trimStringValue)
  @IsString()
  @MinLength(1)
  @MaxLength(CINEMA_LIMITS.captionLabelMaxLength)
  label?: string;

  @ValidateIf(isPresentValue)
  @IsBoolean()
  isClosedCaptions?: boolean;
}

/** `PUT /admin/cinema/caption-tracks/:trackId/file`. */
export class ReplaceCinemaCaptionFileDto {
  @IsString()
  @MaxLength(VTT_KEY_MAX_LENGTH)
  vttKey!: string;
}
