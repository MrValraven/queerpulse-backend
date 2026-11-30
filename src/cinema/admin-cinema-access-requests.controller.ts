import {
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiCookieAuth,
  ApiForbiddenResponse,
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import {
  CurrentUser,
  CurrentUserData,
} from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { ActiveMemberGuard } from '../auth/guards/active-member.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Feature } from '../common/feature.decorator';
import { UserRole } from '../users/entities/user.entity';
import { CinemaAccessRequestsService } from './cinema-access-requests.service';
import {
  AdminCinemaAccessRequestPage,
  CinemaAccessGrantResponse,
} from './cinema-access-response';
import { AdminCinemaAccessRequestsQuery } from './dto/cinema-access.dto';

/**
 * Waiting for Cinema: members who asked for Cinema access, for staff.
 * Moderator and Admin.
 *
 *   GET    /admin/cinema/access-requests?cursor=          -> AdminCinemaAccessRequestPage
 *   POST   /admin/cinema/access-requests/:requestId/grant -> CinemaAccessGrantResponse (200)
 *   DELETE /admin/cinema/access-requests/:requestId       -> 204
 */
@Feature('cinema')
@ApiTags('Admin: Cinema')
@ApiCookieAuth()
@ApiUnauthorizedResponse({ description: 'Not authenticated.' })
@ApiForbiddenResponse({ description: 'Requires a moderator or admin role.' })
@Controller('admin/cinema/access-requests')
@UseGuards(ActiveMemberGuard, RolesGuard)
@Roles(UserRole.Moderator, UserRole.Admin)
export class AdminCinemaAccessRequestsController {
  constructor(private readonly requests: CinemaAccessRequestsService) {}

  @Get()
  @ApiOperation({ summary: 'Members waiting for Cinema, oldest first.' })
  @ApiOkResponse({ description: '`AdminCinemaAccessRequestPage`.' })
  listWaiting(
    @Query() query: AdminCinemaAccessRequestsQuery,
  ): Promise<AdminCinemaAccessRequestPage> {
    return this.requests.listWaiting(query.cursor);
  }

  @Post(':requestId/grant')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Grant the requesting member Cinema access.' })
  @ApiOkResponse({ description: 'The grant.' })
  @ApiNotFoundResponse({ description: '`cinema_access_request_not_found`.' })
  grantRequest(
    @CurrentUser() user: CurrentUserData,
    @Param('requestId') requestId: string,
  ): Promise<CinemaAccessGrantResponse> {
    return this.requests.grantRequest(user.userId, requestId);
  }

  @Delete(':requestId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Dismiss a request quietly (idempotent).' })
  @ApiNoContentResponse({ description: 'Dismissed; the member hears nothing.' })
  dismissRequest(
    @CurrentUser() user: CurrentUserData,
    @Param('requestId') requestId: string,
  ): Promise<void> {
    return this.requests.dismissRequest(user.userId, requestId);
  }
}
