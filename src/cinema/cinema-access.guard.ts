import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { CurrentUserData } from '../auth/decorators/current-user.decorator';
import { CinemaAccessService } from './cinema-access.service';
import { cinemaError } from './cinema.constants';

/**
 * Cinema v1: passes a member holding a Cinema access grant and answers
 * everyone else 403 `cinema_access_required`. Staff hold no implicit access,
 * so a moderator without a grant is refused like any member. Bound after
 * `ActiveMemberGuard` on every Cinema member route except `GET /cinema/me`
 * and the access request routes. One indexed read per request, so a revoked
 * grant stops new requests at once; playback tokens already minted keep
 * working until they expire.
 */
@Injectable()
export class CinemaAccessGuard implements CanActivate {
  constructor(private readonly access: CinemaAccessService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const { user } = context
      .switchToHttp()
      .getRequest<{ user?: CurrentUserData }>();
    if (!user || !(await this.access.hasAccess(user.userId))) {
      throw cinemaError('cinema_access_required');
    }
    return true;
  }
}
