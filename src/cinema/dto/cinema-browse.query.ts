import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { MAX_PAGE } from '../../common/pagination';
import {
  CINEMA_BROWSE_SORTS,
  CINEMA_COUNTRY_PATTERN,
  CINEMA_FORMATS,
  CINEMA_LANGUAGE_PATTERN,
  CINEMA_LIMITS,
  CINEMA_MADE_BY_VALUES,
  CINEMA_MOODS,
  CINEMA_TITLE_KINDS,
  type CinemaBrowseSort,
  type CinemaFormat,
  type CinemaMadeBy,
  type CinemaMood,
  type CinemaTitleKind,
} from '../cinema.constants';

/** Repeated query keys arrive as an array and a single key as a scalar; both
 *  read as an array here. An absent key stays `undefined`. */
export function toQueryArray(value: unknown): unknown[] | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  return Array.isArray(value) ? (value as unknown[]) : [value];
}

function toQueryArrayCased(
  value: unknown,
  casing: 'upper' | 'lower',
): unknown[] | undefined {
  return toQueryArray(value)?.map((item) => {
    if (typeof item !== 'string') {
      return item;
    }
    return casing === 'upper' ? item.toUpperCase() : item.toLowerCase();
  });
}

/** A blank search reads as no search at all. */
function toSearchText(value: unknown): unknown {
  if (typeof value !== 'string') {
    return value;
  }
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

/** `GET /cinema/titles` (contract 4.2). OR within a parameter, AND across. */
export class CinemaBrowseQuery {
  @IsOptional()
  @IsIn(CINEMA_TITLE_KINDS)
  kind?: CinemaTitleKind;

  @IsOptional()
  @Transform(({ value }) => toQueryArray(value))
  @IsArray()
  @ArrayMaxSize(CINEMA_FORMATS.length)
  @IsIn(CINEMA_FORMATS, { each: true })
  format?: CinemaFormat[];

  @IsOptional()
  @Transform(({ value }) => toQueryArray(value))
  @IsArray()
  @ArrayMaxSize(CINEMA_MADE_BY_VALUES.length)
  @IsIn(CINEMA_MADE_BY_VALUES, { each: true })
  madeBy?: CinemaMadeBy[];

  @IsOptional()
  @Transform(({ value }) => toQueryArrayCased(value, 'upper'))
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  @Matches(CINEMA_COUNTRY_PATTERN, { each: true })
  country?: string[];

  @IsOptional()
  @Transform(({ value }) => toQueryArrayCased(value, 'lower'))
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  @Matches(CINEMA_LANGUAGE_PATTERN, { each: true })
  captions?: string[];

  @IsOptional()
  @Transform(({ value }) => toQueryArray(value))
  @IsArray()
  @ArrayMaxSize(CINEMA_MOODS.length)
  @IsIn(CINEMA_MOODS, { each: true })
  mood?: CinemaMood[];

  @IsOptional()
  @Transform(({ value }) => toSearchText(value))
  @IsString()
  @MaxLength(CINEMA_LIMITS.searchQueryMaxLength)
  q?: string;

  @IsOptional()
  @IsIn(CINEMA_BROWSE_SORTS)
  sort?: CinemaBrowseSort;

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
  @Max(CINEMA_LIMITS.browsePageSizeMax)
  pageSize?: number;
}

/** `GET /cinema/facets?kind=`: counts over visible titles of that kind, or
 *  every visible title. */
export class CinemaFacetsQuery {
  @IsOptional()
  @IsIn(CINEMA_TITLE_KINDS)
  kind?: CinemaTitleKind;
}
