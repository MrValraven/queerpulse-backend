import {
  Controller,
  Delete,
  HttpCode,
  HttpStatus,
  Post,
  UseGuards,
} from '@nestjs/common';
import {
  ApiConflictResponse,
  ApiCookieAuth,
  ApiCreatedResponse,
  ApiNoContentResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import {
  CurrentUser,
  CurrentUserData,
} from '../auth/decorators/current-user.decorator';
import { ActiveMemberGuard } from '../auth/guards/active-member.guard';
import { Feature } from '../common/feature.decorator';
import { CinemaAccessRequestsService } from './cinema-access-requests.service';
import { CinemaAccessRequestState } from './cinema-access-response';

/**
 * A member asks for Cinema access. The controller carries no Cinema grant
 * guard because its callers have no grant by definition.
 */
@Feature('cinema')
@ApiTags('Cinema')
@ApiCookieAuth()
@ApiUnauthorizedResponse({ description: 'Not authenticated.' })
@Controller('cinema/access-requests')
@UseGuards(ActiveMemberGuard)
export class CinemaAccessRequestsController {
  constructor(private readonly accessRequests: CinemaAccessRequestsService) {}

  @Post()
  @ApiOperation({ summary: 'Asks for Cinema access.' })
  @ApiCreatedResponse({ description: '`CinemaAccessRequestState`.' })
  @ApiConflictResponse({
    description:
      '`cinema_access_already_granted` or `cinema_access_request_exists`.',
  })
  requestAccess(
    @CurrentUser() user: CurrentUserData,
  ): Promise<CinemaAccessRequestState> {
    return this.accessRequests.requestAccess(user.userId);
  }

  @Delete('me')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Withdraws the caller request; idempotent.' })
  @ApiNoContentResponse({ description: 'The request is gone.' })
  cancelRequest(@CurrentUser() user: CurrentUserData): Promise<void> {
    return this.accessRequests.cancelRequest(user.userId);
  }
}
