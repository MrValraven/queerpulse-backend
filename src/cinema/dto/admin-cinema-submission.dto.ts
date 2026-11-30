import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
} from 'class-validator';
import { MAX_PAGE } from '../../common/pagination';
import {
  CINEMA_LIMITS,
  CINEMA_SUBMISSION_OPEN_STATUSES,
  CINEMA_SUBMISSION_STATUSES,
  CINEMA_TITLE_KINDS,
  type CinemaSubmissionStatus,
  type CinemaTitleKind,
} from '../cinema.constants';

function trimText({ value }: { value: unknown }): unknown {
  return typeof value === 'string' ? value.trim() : value;
}

/** A blank note after trimming reads as no note. */
function trimToNull({ value }: { value: unknown }): unknown {
  if (typeof value !== 'string') {
    return value;
  }
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

/** `GET /admin/cinema/submissions`: an optional status and a 1-based page. */
export class AdminCinemaSubmissionsQuery {
  @IsOptional()
  @IsIn(CINEMA_SUBMISSION_STATUSES)
  status?: CinemaSubmissionStatus;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_PAGE)
  page?: number;
}

/** `POST /admin/cinema/submissions/:id/status`: move an open submission
 *  between the two open statuses. */
export class SetCinemaSubmissionStatusDto {
  @IsIn(CINEMA_SUBMISSION_OPEN_STATUSES)
  status!: 'received' | 'in_review';
}

/**
 * `POST /admin/cinema/submissions/:id/accept`. The decision note is shown to
 * the submitter. `createDraftTitle: true` also makes a draft title from the
 * submission and then needs a `kind`.
 */
export class AcceptCinemaSubmissionDto {
  @IsOptional()
  @Transform(trimToNull)
  @IsString()
  @MaxLength(CINEMA_LIMITS.decisionNoteMaxLength)
  decisionNote?: string | null;

  @IsBoolean()
  createDraftTitle!: boolean;

  @ValidateIf((body: AcceptCinemaSubmissionDto) => body.createDraftTitle)
  @IsIn(CINEMA_TITLE_KINDS)
  kind?: CinemaTitleKind;
}

/** `POST /admin/cinema/submissions/:id/decline`. The note is required and is
 *  shown to the submitter. */
export class DeclineCinemaSubmissionDto {
  @Transform(trimText)
  @IsString()
  @MinLength(1)
  @MaxLength(CINEMA_LIMITS.decisionNoteMaxLength)
  decisionNote!: string;
}
