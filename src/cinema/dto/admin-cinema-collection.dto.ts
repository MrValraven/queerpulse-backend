import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  MaxLength,
  MinLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { IsImageReference } from '../../common/validators/is-image-reference.decorator';
import type { AdminCinemaTitleRow } from '../admin-cinema-title-reader.service';
import {
  CINEMA_CURATOR_ROLES,
  CINEMA_LIMITS,
  CINEMA_SLUG_PATTERN,
  type CinemaCuratorRole,
  type CinemaPublishStatus,
} from '../cinema.constants';
import type { CinemaCuratorRef, CinemaPersonaRef } from '../cinema-response';

function trimString({ value }: { value: unknown }): unknown {
  return typeof value === 'string' ? value.trim() : value;
}

/** A field that may be left out but never sent as null. */
function isSent(_object: unknown, value: unknown): boolean {
  return value !== undefined;
}

function lowercaseUuid(value: unknown): unknown {
  return typeof value === 'string' ? value.toLowerCase() : value;
}

/** Contract 3.5. Staff see every stored curator, listenable or not. */
export interface AdminCinemaCollection {
  id: string;
  slug: string;
  title: string;
  tagline: string | null;
  essay: string | null;
  coverImageUrl: string | null;
  status: CinemaPublishStatus;
  isShortsShelf: boolean;
  position: number;
  publishedAt: string | null;
  curators: CinemaCuratorRef[];
  entries: {
    title: AdminCinemaTitleRow;
    position: number;
    whyNote: string | null;
    whyCurator: CinemaPersonaRef | null;
  }[];
  updatedAt: string;
}

/** `POST /admin/cinema/collections`. `slug` left out is built from the title. */
export class CreateCinemaCollectionDto {
  @Transform(trimString)
  @IsString()
  @MinLength(1)
  @MaxLength(CINEMA_LIMITS.collectionTitleMaxLength)
  title!: string;

  @IsOptional()
  @IsString()
  @Length(1, CINEMA_LIMITS.slugMaxLength)
  @Matches(CINEMA_SLUG_PATTERN)
  slug?: string;

  @IsOptional()
  @Transform(trimString)
  @IsString()
  @MaxLength(CINEMA_LIMITS.collectionTaglineMaxLength)
  tagline?: string | null;

  @IsOptional()
  @Transform(trimString)
  @IsString()
  @MaxLength(CINEMA_LIMITS.collectionEssayMaxLength)
  essay?: string | null;

  /** A `cinema-poster` upload key from the staff member's own presign. */
  @IsOptional()
  @IsImageReference()
  coverImageUrl?: string | null;

  @IsOptional()
  @IsBoolean()
  isShortsShelf?: boolean;
}

/** `PATCH /admin/cinema/collections/:id`. A field left out stays as it is;
 *  `title`, `slug` and `isShortsShelf` refuse null and the rest take null to
 *  clear. */
export class UpdateCinemaCollectionDto {
  @ValidateIf(isSent)
  @Transform(trimString)
  @IsString()
  @MinLength(1)
  @MaxLength(CINEMA_LIMITS.collectionTitleMaxLength)
  title?: string;

  @ValidateIf(isSent)
  @IsString()
  @Length(1, CINEMA_LIMITS.slugMaxLength)
  @Matches(CINEMA_SLUG_PATTERN)
  slug?: string;

  @IsOptional()
  @Transform(trimString)
  @IsString()
  @MaxLength(CINEMA_LIMITS.collectionTaglineMaxLength)
  tagline?: string | null;

  @IsOptional()
  @Transform(trimString)
  @IsString()
  @MaxLength(CINEMA_LIMITS.collectionEssayMaxLength)
  essay?: string | null;

  @IsOptional()
  @IsImageReference()
  coverImageUrl?: string | null;

  @ValidateIf(isSent)
  @IsBoolean()
  isShortsShelf?: boolean;
}

export class CinemaCollectionEntryDto {
  @IsUUID()
  titleId!: string;

  @IsOptional()
  @Transform(trimString)
  @IsString()
  @MaxLength(CINEMA_LIMITS.whyNoteMaxLength)
  whyNote?: string | null;

  /** One of the collection's curators; the service checks it. */
  @IsOptional()
  @IsUUID()
  whyCuratorPersonaId?: string | null;
}

/** `PUT /admin/cinema/collections/:id/titles`. Array order is position. */
export class ReplaceCinemaCollectionTitlesDto {
  @IsArray()
  @ArrayMaxSize(CINEMA_LIMITS.collectionEntriesMax)
  @ArrayUnique((entry: CinemaCollectionEntryDto) =>
    lowercaseUuid(entry?.titleId),
  )
  @ValidateNested({ each: true })
  @Type(() => CinemaCollectionEntryDto)
  entries!: CinemaCollectionEntryDto[];
}

export class CinemaCollectionCuratorDto {
  @IsUUID()
  personaId!: string;

  @IsIn(CINEMA_CURATOR_ROLES)
  role!: CinemaCuratorRole;
}

/** `PUT /admin/cinema/collections/:id/curators`. Array order is position. */
export class ReplaceCinemaCollectionCuratorsDto {
  @IsArray()
  @ArrayMaxSize(CINEMA_LIMITS.collectionCuratorsMax)
  @ArrayUnique((curator: CinemaCollectionCuratorDto) =>
    lowercaseUuid(curator?.personaId),
  )
  @ValidateNested({ each: true })
  @Type(() => CinemaCollectionCuratorDto)
  curators!: CinemaCollectionCuratorDto[];
}

/** `PUT /admin/cinema/collection-order`. Every collection once, in order. */
export class CinemaCollectionOrderDto {
  @IsArray()
  @ArrayMaxSize(500)
  @IsUUID('all', { each: true })
  collectionIds!: string[];
}
