import { Controller, Get, UseGuards } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  ApiCookieAuth,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { Repository } from 'typeorm';
import {
  CurrentUser,
  CurrentUserData,
} from '../auth/decorators/current-user.decorator';
import { ActiveMemberGuard } from '../auth/guards/active-member.guard';
import { Feature } from '../common/feature.decorator';
import { UserStaffRole } from '../users/entities/user-staff-role.entity';
import { CinemaAccessRequestsService } from './cinema-access-requests.service';
import { CinemaMe } from './cinema-access-response';
import { CinemaAccessService } from './cinema-access.service';
import { canMaintainCinema } from './cinema-staff';

// No `CinemaAccessGuard` here on purpose: this route answers
// `hasAccess: false` so the frontend can render the Waiting state.
@Feature('cinema')
@ApiTags('Cinema')
@ApiCookieAuth()
@ApiUnauthorizedResponse({ description: 'Not authenticated.' })
@Controller('cinema')
@UseGuards(ActiveMemberGuard)
export class CinemaMeController {
  constructor(
    private readonly access: CinemaAccessService,
    private readonly accessRequests: CinemaAccessRequestsService,
    @InjectRepository(UserStaffRole)
    private readonly staffRoles: Repository<UserStaffRole>,
  ) {}

  @Get('me')
  @ApiOperation({
    summary:
      'Whether the caller has Cinema access, whether an access request of theirs is waiting, and whether they maintain Cinema.',
  })
  @ApiOkResponse({
    description:
      '`CinemaMe`. `hasPendingRequest` reads false whenever `hasAccess` is true. `canManage` is true for a Moderator, an Admin or an editorial grant holder, with or without a Cinema grant.',
  })
  async me(@CurrentUser() user: CurrentUserData): Promise<CinemaMe> {
    const hasAccess = await this.access.hasAccess(user.userId);
    const [hasPendingRequest, canManage] = await Promise.all([
      hasAccess
        ? Promise.resolve(false)
        : this.accessRequests.hasPendingRequest(user.userId),
      canMaintainCinema(this.staffRoles, user),
    ]);
    return { hasAccess, hasPendingRequest, canManage };
  }
}
