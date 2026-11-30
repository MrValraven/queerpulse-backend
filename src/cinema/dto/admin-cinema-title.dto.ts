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
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  registerDecorator,
  ValidateIf,
  type ValidationOptions,
} from 'class-validator';
import { MAX_PAGE } from '../../common/pagination';
import { IsImageReference } from '../../common/validators/is-image-reference.decorator';
import {
  CINEMA_ADMIN_TITLE_FILTERS,
  CINEMA_COUNTRY_PATTERN,
  CINEMA_FORMATS,
  CINEMA_LANGUAGE_PATTERN,
  CINEMA_LIMITS,
  CINEMA_MOODS,
  CINEMA_SLUG_PATTERN,
  CINEMA_TAKEDOWN_REASONS,
  CINEMA_TITLE_KINDS,
  type CinemaAdminTitleFilter,
  type CinemaFormat,
  type CinemaMood,
  type CinemaTakedownReason,
  type CinemaTitleKind,
} from '../cinema.constants';

function trimString({ value }: { value: unknown }): unknown {
  return typeof value === 'string' ? value.trim() : value;
}

/** A PATCH field that may be left out but never sent as null. */
function isSent(_object: unknown, value: unknown): boolean {
  return value !== undefined;
}

function lowercaseUuid({ value }: { value: unknown }): unknown {
  return typeof value === 'string' ? value.toLowerCase() : value;
}

/** Whether `value` is a film year Cinema accepts: a whole number from 1888 to
 *  the current UTC year plus one, or null. */
export function isCinemaYearValue(value: unknown, now = new Date()): boolean {
  if (value === null) return true;
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= CINEMA_LIMITS.yearMin &&
    value <= now.getUTCFullYear() + 1
  );
}

/** A film year: 1888 to the current UTC year plus one, or null. */
export function IsCinemaYear(
  validationOptions?: ValidationOptions,
): PropertyDecorator {
  return (target: object, propertyName: string | symbol) => {
    registerDecorator({
      name: 'isCinemaYear',
      target: target.constructor,
      propertyName: String(propertyName),
      options: validationOptions,
      validator: {
        validate(value: unknown): boolean {
          return isCinemaYearValue(value);
        },
        defaultMessage(): string {
          return `year must be a whole number from ${CINEMA_LIMITS.yearMin} to next year, or null`;
        },
      },
    });
  };
}

/** `GET /admin/cinema/titles`. */
export class AdminCinemaTitlesQuery {
  @IsOptional()
  @IsIn(CINEMA_ADMIN_TITLE_FILTERS)
  filter?: CinemaAdminTitleFilter;

  /** Trimmed; an empty value reads as no search. */
  @IsOptional()
  @Transform(trimString)
  @IsString()
  @MaxLength(CINEMA_LIMITS.searchQueryMaxLength)
  q?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_PAGE)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(CINEMA_LIMITS.adminTitlesPageSizeMax)
  pageSize?: number;
}

/** `POST /admin/cinema/titles`. `slug` left out is built from the title. */
export class CreateCinemaTitleDto {
  @IsIn(CINEMA_TITLE_KINDS)
  kind!: CinemaTitleKind;

  @Transform(trimString)
  @IsString()
  @MinLength(1)
  @MaxLength(CINEMA_LIMITS.titleMaxLength)
  title!: string;

  /** Left out, it is built from the title. Null is refused. */
  @ValidateIf(isSent)
  @IsString()
  @Length(1, CINEMA_LIMITS.slugMaxLength)
  @Matches(CINEMA_SLUG_PATTERN)
  slug?: string;

  @IsOptional()
  @IsIn(CINEMA_FORMATS)
  format?: CinemaFormat | null;

  /** Trimmed; the service stores an empty synopsis as null. */
  @IsOptional()
  @Transform(trimString)
  @IsString()
  @MaxLength(CINEMA_LIMITS.descriptionMaxLength)
  description?: string | null;

  /** A `cinema-poster` key from the staff member's own presign. */
  @IsOptional()
  @IsImageReference()
  coverImageUrl?: string | null;
}

/**
 * `PATCH /admin/cinema/titles/:id`. Every field is optional and an absent
 * field stays as it is; `null` clears a nullable field. A standalone class so
 * the media reference coverage walk finds `coverImageUrl` on it.
 */
export class UpdateCinemaTitleDto {
  @ValidateIf(isSent)
  @IsIn(CINEMA_TITLE_KINDS)
  kind?: CinemaTitleKind;

  @ValidateIf(isSent)
  @Transform(trimString)
  @IsString()
  @MinLength(1)
  @MaxLength(CINEMA_LIMITS.titleMaxLength)
  title?: string;

  @ValidateIf(isSent)
  @IsString()
  @Length(1, CINEMA_LIMITS.slugMaxLength)
  @Matches(CINEMA_SLUG_PATTERN)
  slug?: string;

  @IsOptional()
  @IsIn(CINEMA_FORMATS)
  format?: CinemaFormat | null;

  @IsOptional()
  @IsCinemaYear()
  year?: number | null;

  /** ISO 3166-1 alpha-2 codes, uppercase. */
  @ValidateIf(isSent)
  @IsArray()
  @ArrayMaxSize(CINEMA_LIMITS.countriesMax)
  @ArrayUnique()
  @Matches(CINEMA_COUNTRY_PATTERN, { each: true })
  countries?: string[];

  /** ISO 639-1 codes, lowercase. */
  @ValidateIf(isSent)
  @IsArray()
  @ArrayMaxSize(CINEMA_LIMITS.spokenLanguagesMax)
  @ArrayUnique()
  @Matches(CINEMA_LANGUAGE_PATTERN, { each: true })
  spokenLanguages?: string[];

  /** Trimmed; an empty synopsis is stored as null. */
  @IsOptional()
  @Transform(trimString)
  @IsString()
  @MaxLength(CINEMA_LIMITS.descriptionMaxLength)
  description?: string | null;

  /** Trimmed; an empty statement is stored as null. */
  @IsOptional()
  @Transform(trimString)
  @IsString()
  @MaxLength(CINEMA_LIMITS.directorStatementMaxLength)
  directorStatement?: string | null;

  @ValidateIf(isSent)
  @IsArray()
  @ArrayMaxSize(CINEMA_LIMITS.moodsMax)
  @ArrayUnique()
  @IsIn(CINEMA_MOODS, { each: true })
  moods?: CinemaMood[];

  @ValidateIf(isSent)
  @IsBoolean()
  hasPhotosensitivityWarning?: boolean;

  /** A `cinema-poster` key from the staff member's own presign. */
  @IsOptional()
  @IsImageReference()
  coverImageUrl?: string | null;
}

/** `POST /admin/cinema/titles/:id/take-down`. A `reportId` needs the
 *  `report_upheld` reason and a `cinema_title` report about this film. */
export class CinemaTakedownDto {
  @IsIn(CINEMA_TAKEDOWN_REASONS)
  reasonCode!: CinemaTakedownReason;

  /** Staff only, never shown to members. Trimmed; empty is stored as null. */
  @IsOptional()
  @Transform(trimString)
  @IsString()
  @MaxLength(CINEMA_LIMITS.takedownNoteMaxLength)
  note?: string | null;

  @IsOptional()
  @Transform(lowercaseUuid)
  @IsUUID()
  reportId?: string | null;
}
