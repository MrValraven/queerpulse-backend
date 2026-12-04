import { Injectable } from '@nestjs/common';
import { grantGuard } from '../feature-access-grants/feature-grant-guard';
import { CinemaAccessService } from './cinema-access.service';
import { cinemaError } from './cinema.constants';

/**
 * Cinema v1: passes a member holding a Cinema access grant and answers
 * everyone else 403 `cinema_access_required` (see `grantGuard`). Staff hold
 * no implicit access, so a moderator without a grant is refused like any
 * member. Bound after `ActiveMemberGuard` on every Cinema member route except
 * `GET /cinema/me` and the access request routes. Playback tokens already
 * minted keep working until they expire.
 */
@Injectable()
export class CinemaAccessGuard extends grantGuard(CinemaAccessService, () =>
  cinemaError('cinema_access_required'),
) {}
