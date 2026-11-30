import {
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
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
import { CinemaAccessGrantResponse } from './cinema-access-response';
import { CinemaAccessService } from './cinema-access.service';

// The member drawer's Cinema access line. Shares the `admin/members` prefix
// with the other drawer controllers; these three routes are moderator work,
// so this controller opens them to Moderator and Admin.
@Feature('cinema')
@ApiTags('Admin: Cinema')
@ApiCookieAuth()
@ApiUnauthorizedResponse({ description: 'Not authenticated.' })
@ApiForbiddenResponse({ description: 'Requires a moderator or admin role.' })
@Controller('admin/members')
@UseGuards(ActiveMemberGuard, RolesGuard)
@Roles(UserRole.Moderator, UserRole.Admin)
export class AdminCinemaAccessController {
  constructor(private readonly access: CinemaAccessService) {}

  @Get(':id/cinema-access')
  @ApiOperation({ summary: "A member's Cinema access grant, or nothing." })
  @ApiOkResponse({ description: 'The grant, or an empty body for none.' })
  @ApiNotFoundResponse({ description: '`cinema_member_not_found`.' })
  getAccess(
    @Param('id', ParseUUIDPipe) memberId: string,
  ): Promise<CinemaAccessGrantResponse | null> {
    return this.access.getGrant(memberId);
  }

  @Post(':id/cinema-access')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Grant a member Cinema access (idempotent).' })
  @ApiOkResponse({ description: 'The grant.' })
  @ApiNotFoundResponse({ description: '`cinema_member_not_found`.' })
  grantAccess(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) memberId: string,
  ): Promise<CinemaAccessGrantResponse> {
    return this.access.grant(user.userId, memberId);
  }

  @Delete(':id/cinema-access')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: "Revoke a member's Cinema access (idempotent)." })
  @ApiNoContentResponse({ description: 'Access revoked.' })
  @ApiNotFoundResponse({ description: '`cinema_member_not_found`.' })
  revokeAccess(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) memberId: string,
  ): Promise<void> {
    return this.access.revoke(user.userId, memberId);
  }
}
