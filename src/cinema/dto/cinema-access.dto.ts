import { IsOptional, IsString, MaxLength } from 'class-validator';
import { CINEMA_LIMITS } from '../cinema.constants';

/** `GET /admin/cinema/access-requests`: an opaque keyset cursor; a malformed value reads as the first page. */
export class AdminCinemaAccessRequestsQuery {
  @IsOptional()
  @IsString()
  @MaxLength(CINEMA_LIMITS.accessRequestCursorMaxLength)
  cursor?: string;
}
