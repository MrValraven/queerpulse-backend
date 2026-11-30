import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
  ValidateNested,
  ValidationArguments,
  ValidationOptions,
  registerDecorator,
} from 'class-validator';
import {
  CINEMA_CREDIT_ROLES,
  CINEMA_LIMITS,
  type CinemaCreditRole,
} from '../cinema.constants';

const MAX_SECONDS_VALUE = 2147483647;
const CREDIT_ORDER_MAX = 100;
const CONTENT_NOTES_BODY_MAX = 100;

const trimStringValue = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim() : value;

/** `@ValidateIf` helper for PATCH fields that refuse null: validate whenever
 *  the field is present, so `null` fails the type check. */
const isPresentValue = (_body: object, value: unknown): boolean =>
  value !== undefined;

/** `POST /admin/cinema/titles/:id/credits`. Staff never send identity tags;
 *  only the credited persona's owners write them. */
export class CinemaCreditDto {
  @IsIn(CINEMA_CREDIT_ROLES)
  role!: CinemaCreditRole;

  @Transform(trimStringValue)
  @IsString()
  @MinLength(1)
  @MaxLength(CINEMA_LIMITS.creditDisplayNameMaxLength)
  displayName!: string;

  /** A persona that passes the listenable rule, or null/absent for a plain
   *  name. */
  @IsOptional()
  @IsUUID()
  personaId?: string | null;
}

/** `PATCH /admin/cinema/credits/:creditId`: an absent field stays as it is,
 *  `personaId: null` unlinks the persona. */
export class UpdateCinemaCreditDto {
  @ValidateIf(isPresentValue)
  @IsIn(CINEMA_CREDIT_ROLES)
  role?: CinemaCreditRole;

  @ValidateIf(isPresentValue)
  @Transform(trimStringValue)
  @IsString()
  @MinLength(1)
  @MaxLength(CINEMA_LIMITS.creditDisplayNameMaxLength)
  displayName?: string;

  @IsOptional()
  @IsUUID()
  personaId?: string | null;
}

/** `PUT /admin/cinema/titles/:id/credit-order`: every credit of the title
 *  exactly once (the service answers `cinema_credit_order_mismatch`). */
export class CinemaCreditOrderDto {
  @IsArray()
  @ArrayMaxSize(CREDIT_ORDER_MAX)
  @IsUUID('4', { each: true })
  creditIds!: string[];
}

/** The note's end is not before its start. A missing half passes (the
 *  database check only compares two present values). */
function IsNotBeforeStartSeconds(validationOptions?: ValidationOptions) {
  return (target: object, propertyName: string): void => {
    registerDecorator({
      name: 'isNotBeforeStartSeconds',
      target: target.constructor,
      propertyName,
      options: validationOptions,
      validator: {
        validate(value: unknown, args: ValidationArguments): boolean {
          const startSeconds = (args.object as { startSeconds?: unknown })
            .startSeconds;
          if (typeof value !== 'number' || typeof startSeconds !== 'number') {
            return true;
          }
          return value >= startSeconds;
        },
        defaultMessage(): string {
          return 'endSeconds must not be before startSeconds';
        },
      },
    });
  };
}

export class CinemaContentNoteInputDto {
  @Transform(trimStringValue)
  @IsString()
  @MinLength(1)
  @MaxLength(CINEMA_LIMITS.contentNoteTopicMaxLength)
  topic!: string;

  /** Trimmed; the service stores an empty detail as null. */
  @IsOptional()
  @Transform(trimStringValue)
  @IsString()
  @MaxLength(CINEMA_LIMITS.contentNoteDetailMaxLength)
  detail?: string | null;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(MAX_SECONDS_VALUE)
  startSeconds?: number | null;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(MAX_SECONDS_VALUE)
  @IsNotBeforeStartSeconds()
  endSeconds?: number | null;
}

/** `PUT /admin/cinema/titles/:id/content-notes`: the whole list, array order
 *  is position. The DTO caps the body at 100 so the service, not the DTO,
 *  answers the 21st note with 409 `cinema_content_note_limit`. */
export class ReplaceCinemaContentNotesDto {
  @IsArray()
  @ArrayMaxSize(CONTENT_NOTES_BODY_MAX)
  @ValidateNested({ each: true })
  @Type(() => CinemaContentNoteInputDto)
  notes!: CinemaContentNoteInputDto[];
}
