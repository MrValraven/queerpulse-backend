import { ArrayMaxSize, ArrayUnique, IsArray, IsIn } from 'class-validator';
import {
  CINEMA_IDENTITY_TAGS,
  type CinemaIdentityTag,
} from '../cinema.constants';

/**
 * `PUT /cinema/credits/:id/identity-tags`. The full list the credited
 * persona's owners declare for themselves; `[]` clears it. Unknown or repeated
 * tags answer 400.
 */
export class SetCinemaIdentityTagsDto {
  @IsArray()
  @ArrayMaxSize(CINEMA_IDENTITY_TAGS.length)
  @ArrayUnique()
  @IsIn(CINEMA_IDENTITY_TAGS, { each: true })
  identityTags!: CinemaIdentityTag[];
}
