import { Transform } from 'class-transformer';
import {
  IsEnum,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
} from 'class-validator';
import { SubprofileKind } from '../../subprofiles/entities/subprofile.entity';
import { CINEMA_LIMITS } from '../cinema.constants';

const trimQueryText = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim() : value;

/** `GET /admin/cinema/persona-search?q=&kind=`: `q` is trimmed and holds 1 to
 *  80 characters; `kind` narrows the search to one persona kind. */
export class AdminCinemaPersonaSearchQuery {
  @Transform(trimQueryText)
  @IsString()
  @MinLength(1)
  @MaxLength(CINEMA_LIMITS.searchQueryMaxLength)
  q!: string;

  @IsOptional()
  @IsEnum(SubprofileKind)
  kind?: SubprofileKind;
}
