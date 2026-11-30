import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiCookieAuth,
  ApiForbiddenResponse,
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
import { StaffRoles } from '../auth/decorators/staff-roles.decorator';
import { ActiveMemberGuard } from '../auth/guards/active-member.guard';
import { RolesOrStaffGuard } from '../auth/guards/roles-or-staff.guard';
import { Feature } from '../common/feature.decorator';
import { UserRole } from '../users/entities/user.entity';
import {
  AdminCinemaConsoleService,
  AdminCinemaCounts,
} from './admin-cinema-console.service';
import { CinemaPersonaRef } from './cinema-response';
import { AdminCinemaPersonaSearchQuery } from './dto/admin-cinema-console.dto';

/**
 * The Cinema console: header counts and the persona picker's search.
 * Maintainer routes (Moderator, Admin or the `editorial` grant).
 *
 *   GET /admin/cinema/counts                    -> AdminCinemaCounts
 *   GET /admin/cinema/persona-search?q=&kind=   -> CinemaPersonaRef[]
 *
 * Owns no route under `titles`, `collections` or `access-requests`, so it
 * never shadows the other `admin/cinema` controllers.
 */
@Feature('cinema')
@ApiTags('Admin: Cinema')
@ApiCookieAuth()
@ApiUnauthorizedResponse({ description: 'Not authenticated.' })
@ApiForbiddenResponse({
  description: 'Requires a moderator, an admin or the editorial grant.',
})
@Controller('admin/cinema')
@UseGuards(ActiveMemberGuard, RolesOrStaffGuard)
@Roles(UserRole.Moderator, UserRole.Admin)
@StaffRoles('editorial')
export class AdminCinemaConsoleController {
  constructor(private readonly console: AdminCinemaConsoleService) {}

  @Get('counts')
  @ApiOperation({
    summary:
      'Submissions received and members waiting for access. Editorial-only staff read 0 waiting.',
  })
  @ApiOkResponse({ description: '`AdminCinemaCounts`.' })
  counts(@CurrentUser() user: CurrentUserData): Promise<AdminCinemaCounts> {
    return this.console.counts(user);
  }

  @Get('persona-search')
  @ApiOperation({
    summary: 'Listenable personas by name or handle, 20 at most.',
  })
  @ApiOkResponse({ description: '`CinemaPersonaRef[]`.' })
  @ApiBadRequestResponse({
    description: '`q` is empty or longer than 80, or `kind` is unknown.',
  })
  personaSearch(
    @Query() query: AdminCinemaPersonaSearchQuery,
  ): Promise<CinemaPersonaRef[]> {
    return this.console.searchPersonas(query);
  }
}
