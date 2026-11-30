import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsISO8601,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
  ValidateNested,
} from 'class-validator';
import {
  CINEMA_LIMITS,
  CINEMA_OPEN_CALL_TYPES,
  CINEMA_SLUG_PATTERN,
  type CinemaOpenCallType,
} from '../cinema.constants';

const trimText = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim() : value;

export class CinemaOpenCallDetailDto {
  @Transform(trimText)
  @IsString()
  @MinLength(1)
  @MaxLength(CINEMA_LIMITS.openCallDetailLabelMaxLength)
  label!: string;

  @Transform(trimText)
  @IsString()
  @MinLength(1)
  @MaxLength(CINEMA_LIMITS.openCallDetailValueMaxLength)
  value!: string;
}

/** `POST /admin/cinema/open-calls`: a draft. `title`, `callType`, `brief` and
 *  `deadlineAt` are required; `slug` defaults to one made from the title. */
export class CreateCinemaOpenCallDto {
  @Transform(trimText)
  @IsString()
  @MinLength(1)
  @MaxLength(CINEMA_LIMITS.openCallTitleMaxLength)
  title!: string;

  @IsOptional()
  @IsString()
  @MaxLength(CINEMA_LIMITS.slugMaxLength)
  @Matches(CINEMA_SLUG_PATTERN, {
    message: 'slug must be lowercase letters, digits and single hyphens',
  })
  slug?: string;

  @IsIn(CINEMA_OPEN_CALL_TYPES)
  callType!: CinemaOpenCallType;

  @Transform(trimText)
  @IsString()
  @MinLength(1)
  @MaxLength(CINEMA_LIMITS.openCallBriefMaxLength)
  brief!: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(CINEMA_LIMITS.openCallDetailsMax)
  @ValidateNested({ each: true })
  @Type(() => CinemaOpenCallDetailDto)
  details?: CinemaOpenCallDetailDto[];

  @IsISO8601({ strict: true, strictSeparator: true })
  @Matches(/(?:Z|[+-]\d{2}:\d{2})$/, {
    message: 'deadlineAt must carry a time zone offset',
  })
  deadlineAt!: string;
}

/** `PATCH /admin/cinema/open-calls/:id`: any subset of the create fields. */
export class UpdateCinemaOpenCallDto {
  @IsOptional()
  @Transform(trimText)
  @IsString()
  @MinLength(1)
  @MaxLength(CINEMA_LIMITS.openCallTitleMaxLength)
  title?: string;

  @IsOptional()
  @IsString()
  @MaxLength(CINEMA_LIMITS.slugMaxLength)
  @Matches(CINEMA_SLUG_PATTERN, {
    message: 'slug must be lowercase letters, digits and single hyphens',
  })
  slug?: string;

  @IsOptional()
  @IsIn(CINEMA_OPEN_CALL_TYPES)
  callType?: CinemaOpenCallType;

  @IsOptional()
  @Transform(trimText)
  @IsString()
  @MinLength(1)
  @MaxLength(CINEMA_LIMITS.openCallBriefMaxLength)
  brief?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(CINEMA_LIMITS.openCallDetailsMax)
  @ValidateNested({ each: true })
  @Type(() => CinemaOpenCallDetailDto)
  details?: CinemaOpenCallDetailDto[];

  @IsOptional()
  @IsISO8601({ strict: true, strictSeparator: true })
  @Matches(/(?:Z|[+-]\d{2}:\d{2})$/, {
    message: 'deadlineAt must carry a time zone offset',
  })
  deadlineAt?: string;
}
