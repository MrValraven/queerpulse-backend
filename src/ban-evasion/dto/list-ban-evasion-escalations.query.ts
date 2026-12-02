import { Type } from 'class-transformer';
import {
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { BanEvasionEscalationStatus } from '../entities/ban-evasion-escalation.entity';

/** Rows per page when the caller names no `limit` (ENG-717). Every row runs
 *  a cross-community assessment, so pages stay small. */
export const BAN_EVASION_ESCALATIONS_DEFAULT_LIMIT = 25;

/** The largest `limit` a caller may ask for. */
export const BAN_EVASION_ESCALATIONS_MAX_LIMIT = 50;

/**
 * `GET /admin/ban-evasion/escalations?status=open&limit=&cursor=`.
 *
 * Defaults to the open queue, which is the thing staff are actually on shift
 * for. `status=resolved` reads the history.
 *
 * Paging (ENG-717): a request that names `limit` or `cursor` gets the shared
 * `CursorPage` envelope (`{ data, pageInfo: { nextCursor, hasMore } }`). A
 * request with neither keeps the bare array it always got, holding the newest
 * `BAN_EVASION_ESCALATIONS_DEFAULT_LIMIT` rows.
 */
export class ListBanEvasionEscalationsQuery {
  @IsOptional()
  @IsEnum(BanEvasionEscalationStatus)
  status?: BanEvasionEscalationStatus;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(BAN_EVASION_ESCALATIONS_MAX_LIMIT)
  limit?: number;

  /** The `nextCursor` of the page before. Opaque; a malformed value reads as
   *  the first page. */
  @IsOptional()
  @IsString()
  @MaxLength(512)
  cursor?: string;
}
