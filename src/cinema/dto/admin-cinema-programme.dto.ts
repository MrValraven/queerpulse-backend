import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsISO8601,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  ValidateNested,
  registerDecorator,
  type ValidationArguments,
} from 'class-validator';
import { CINEMA_LIMITS } from '../cinema.constants';

const DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** Every pick in one week names a different film. */
function HasUniquePickTitles(): PropertyDecorator {
  return (target, propertyKey) => {
    registerDecorator({
      name: 'hasUniquePickTitles',
      target: target.constructor,
      propertyName: propertyKey as string,
      validator: {
        validate(value: unknown): boolean {
          if (!Array.isArray(value)) return false;
          const titleIds = (value as { titleId?: unknown }[]).map(
            (pick) => pick?.titleId,
          );
          return new Set(titleIds).size === titleIds.length;
        },
        defaultMessage(validationArguments?: ValidationArguments): string {
          return `${validationArguments?.property ?? 'picks'} must name each film once per week`;
        },
      },
    });
  };
}

/** `GET /admin/cinema/programme?before=`: a date written YYYY-MM-DD. */
export class AdminCinemaProgrammeQuery {
  @IsOptional()
  @IsString()
  @Matches(DATE_ONLY_PATTERN, {
    message: 'before must be a date written YYYY-MM-DD',
  })
  @IsISO8601({ strict: true })
  before?: string;
}

export class CinemaProgrammePickDto {
  @IsUUID()
  titleId!: string;

  @IsOptional()
  @IsString()
  @MaxLength(CINEMA_LIMITS.programmeNoteMaxLength)
  note?: string | null;

  @IsOptional()
  @IsUUID()
  curatorPersonaId?: string | null;
}

/** `PUT /admin/cinema/programme/:weekStartsOn`: the whole week, 1 to 8 picks,
 *  index 0 is the cover. */
export class SaveCinemaProgrammeWeekDto {
  @IsArray()
  @ArrayMinSize(CINEMA_LIMITS.programmePicksMin)
  @ArrayMaxSize(CINEMA_LIMITS.programmePicksMax)
  @ValidateNested({ each: true })
  @Type(() => CinemaProgrammePickDto)
  @HasUniquePickTitles()
  picks!: CinemaProgrammePickDto[];
}
