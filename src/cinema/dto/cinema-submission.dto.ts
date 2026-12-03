import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  IsUrl,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
  registerDecorator,
  type ValidationArguments,
  type ValidationOptions,
} from 'class-validator';
import { IsImageReference } from '../../common/validators/is-image-reference.decorator';
import {
  CINEMA_CAPTION_AVAILABILITY,
  CINEMA_CAPTION_LANGUAGE_PATTERN,
  CINEMA_COUNTRY_PATTERN,
  CINEMA_FILM_DELIVERIES,
  CINEMA_FORMATS,
  CINEMA_LANGUAGE_PATTERN,
  CINEMA_LIMITS,
  type CinemaCaptionAvailability,
  type CinemaFilmDelivery,
  type CinemaFormat,
} from '../cinema.constants';
import { IsCinemaYear } from './admin-cinema-title.dto';

const trimStringValue = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim() : value;

/** Passes when `endSeconds` is absent or null, when `startSeconds` is, or when
 *  the end does not come before the start. */
function IsNotBeforeStartSeconds(validationOptions?: ValidationOptions) {
  return (target: object, propertyName: string): void => {
    registerDecorator({
      name: 'isNotBeforeStartSeconds',
      target: target.constructor,
      propertyName,
      options: validationOptions,
      validator: {
        validate(value: unknown, args: ValidationArguments): boolean {
          const { startSeconds } = args.object as {
            startSeconds?: number | null;
          };
          if (typeof value !== 'number' || typeof startSeconds !== 'number') {
            return true;
          }
          return value >= startSeconds;
        },
        defaultMessage: () => 'endSeconds must not come before startSeconds',
      },
    });
  };
}

/** One content note on a submission; the limits match a title's notes. */
export class CinemaSubmissionContentNoteDto {
  @Transform(trimStringValue)
  @IsString()
  @MinLength(1)
  @MaxLength(CINEMA_LIMITS.contentNoteTopicMaxLength)
  topic!: string;

  @IsOptional()
  @Transform(trimStringValue)
  @IsString()
  @MaxLength(CINEMA_LIMITS.contentNoteDetailMaxLength)
  detail?: string | null;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(2147483647)
  startSeconds?: number | null;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(2147483647)
  @IsNotBeforeStartSeconds()
  endSeconds?: number | null;
}

/**
 * `POST /cinema/submissions`. `rightsConfirmed` and `termsVersion` are checked
 * by the service so each answers its own `cinema_*` code: a missing or false
 * confirmation reads 422 `cinema_rights_not_confirmed`, an old terms version
 * reads 409 `cinema_terms_version_outdated`.
 */
export class CreateCinemaSubmissionDto {
  /** Required: a persona the caller owns or co-owns, of a kind in
   *  `CINEMA_SUBMISSION_PERSONA_KINDS`. Validation lets a missing value
   *  through so the service answers 422
   *  `cinema_submission_persona_required`, which names the cause. */
  @IsOptional()
  @IsUUID()
  personaId?: string | null;

  /** A published open call whose deadline is still ahead. */
  @IsOptional()
  @IsUUID()
  openCallId?: string | null;

  @Transform(trimStringValue)
  @IsString()
  @MinLength(1)
  @MaxLength(CINEMA_LIMITS.submissionTitleMaxLength)
  title!: string;

  @IsOptional()
  @Transform(trimStringValue)
  @IsString()
  @MaxLength(CINEMA_LIMITS.originalTitleMaxLength)
  originalTitle?: string | null;

  @Transform(trimStringValue)
  @IsString()
  @MinLength(1)
  @MaxLength(CINEMA_LIMITS.directorNameMaxLength)
  directorName!: string;

  @IsOptional()
  @IsCinemaYear()
  year?: number | null;

  @IsInt()
  @Min(1)
  @Max(CINEMA_LIMITS.runtimeMinutesMax)
  runtimeMinutes!: number;

  /** ISO 3166-1 alpha-2, uppercase. The form's "other" sends null. */
  @IsOptional()
  @IsString()
  @Matches(CINEMA_COUNTRY_PATTERN)
  country?: string | null;

  /** ISO 639-1, lowercase. The form's "other" sends null. */
  @IsOptional()
  @IsString()
  @Matches(CINEMA_LANGUAGE_PATTERN)
  language?: string | null;

  @IsIn(CINEMA_FORMATS)
  format!: CinemaFormat;

  @Transform(trimStringValue)
  @IsString()
  @MinLength(1)
  @MaxLength(CINEMA_LIMITS.synopsisMaxLength)
  synopsis!: string;

  @IsOptional()
  @Transform(trimStringValue)
  @IsString()
  @MaxLength(CINEMA_LIMITS.statementMaxLength)
  statement?: string | null;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(CINEMA_LIMITS.submissionContentNotesMax)
  @ValidateNested({ each: true })
  @Type(() => CinemaSubmissionContentNoteDto)
  contentNotes?: CinemaSubmissionContentNoteDto[];

  @IsIn(CINEMA_CAPTION_AVAILABILITY)
  captionAvailability!: CinemaCaptionAvailability;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(CINEMA_LIMITS.submissionCaptionLanguagesMax)
  @ArrayUnique()
  @Matches(CINEMA_CAPTION_LANGUAGE_PATTERN, { each: true })
  captionLanguages?: string[];

  /** A `cinema-poster` upload key from the caller's own presign. */
  @IsOptional()
  @IsImageReference()
  posterKey?: string | null;

  /** How the film reaches our team: `upload` sends the file through
   *  `POST /cinema/submissions/:id/video-upload`, `link` a screener link.
   *  Missing reads as `link`, so a v1 client keeps working. */
  @IsOptional()
  @IsIn(CINEMA_FILM_DELIVERIES)
  filmDelivery?: CinemaFilmDelivery;

  /** Private to the submitter and staff; https links only. Required by the
   *  service for `link` (422 `cinema_screener_url_required`) and stored when
   *  sent with `upload`. */
  @IsOptional()
  @Transform(trimStringValue)
  @IsUrl({ protocols: ['https'], require_protocol: true, require_tld: true })
  @MaxLength(CINEMA_LIMITS.screenerUrlMaxLength)
  screenerUrl?: string | null;

  @IsOptional()
  @Transform(trimStringValue)
  @IsString()
  @MaxLength(CINEMA_LIMITS.notesMaxLength)
  notes?: string | null;

  @IsOptional()
  @IsBoolean()
  rightsConfirmed?: boolean;

  @IsString()
  @MaxLength(64)
  termsVersion!: string;
}

/** `POST /cinema/submissions/:id/video-upload`. The service answers 422
 *  `cinema_video_wrong_type` for a type outside `video/*` and 422
 *  `cinema_video_too_large` past `CINEMA_LIMITS.submissionVideoMaxBytes`. */
export class CinemaSubmissionVideoUploadDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  byteSize!: number;

  @IsString()
  @MaxLength(100)
  contentType!: string;
}

/** `PATCH /cinema/submissions/:id/screener`: the create body's screener rules,
 *  required. */
export class UpdateCinemaSubmissionScreenerDto {
  @Transform(trimStringValue)
  @IsUrl({ protocols: ['https'], require_protocol: true, require_tld: true })
  @MaxLength(CINEMA_LIMITS.screenerUrlMaxLength)
  screenerUrl!: string;
}
