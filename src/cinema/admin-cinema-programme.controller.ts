import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiCookieAuth,
  ApiForbiddenResponse,
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
  ApiUnprocessableEntityResponse,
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
  AdminCinemaProgrammeService,
  type AdminCinemaProgrammeWeek,
} from './admin-cinema-programme.service';
import {
  AdminCinemaProgrammeQuery,
  SaveCinemaProgrammeWeekDto,
} from './dto/admin-cinema-programme.dto';

/**
 * Staff programming of the Cinema hub week by week. Moderator, Admin and the
 * `editorial` grant (Cinema Maintainer).
 *
 *   GET    /admin/cinema/programme?before=            -> AdminCinemaProgrammeWeek[]
 *   PUT    /admin/cinema/programme/:weekStartsOn      -> AdminCinemaProgrammeWeek
 *   DELETE /admin/cinema/programme/:weekStartsOn      -> 204
 */
@Feature('cinema')
@ApiTags('Admin: Cinema')
@ApiCookieAuth()
@ApiUnauthorizedResponse({ description: 'Not authenticated.' })
@ApiForbiddenResponse({
  description: 'Requires a moderator or admin role, or the editorial grant.',
})
@Controller('admin/cinema/programme')
@UseGuards(ActiveMemberGuard, RolesOrStaffGuard)
@Roles(UserRole.Moderator, UserRole.Admin)
@StaffRoles('editorial')
export class AdminCinemaProgrammeController {
  constructor(private readonly programme: AdminCinemaProgrammeService) {}

  @Get()
  @ApiOperation({
    summary:
      'Every future programme week plus the 12 weeks before `before`, newest first.',
  })
  @ApiOkResponse({ description: '`AdminCinemaProgrammeWeek[]`.' })
  @ApiBadRequestResponse({ description: '`before` is not a date.' })
  listWeeks(
    @Query() query: AdminCinemaProgrammeQuery,
  ): Promise<AdminCinemaProgrammeWeek[]> {
    return this.programme.listWeeks(query.before);
  }

  @Put(':weekStartsOn')
  @ApiOperation({
    summary: 'Save a whole programme week: 1 to 8 picks, index 0 is the cover.',
  })
  @ApiOkResponse({ description: 'The saved `AdminCinemaProgrammeWeek`.' })
  @ApiBadRequestResponse({
    description: 'The date is malformed or a film appears twice.',
  })
  @ApiUnprocessableEntityResponse({
    description:
      '`cinema_programme_week_not_monday`, `cinema_programme_title_not_visible`, `cinema_persona_not_linkable` or `cinema_curator_persona_kind`.',
  })
  saveWeek(
    @CurrentUser() user: CurrentUserData,
    @Param('weekStartsOn') weekStartsOn: string,
    @Body() dto: SaveCinemaProgrammeWeekDto,
  ): Promise<AdminCinemaProgrammeWeek> {
    return this.programme.saveWeek(user.userId, weekStartsOn, dto);
  }

  @Delete(':weekStartsOn')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Remove every pick of a programme week.' })
  @ApiNoContentResponse({ description: 'Week removed.' })
  @ApiNotFoundResponse({ description: '`cinema_programme_week_not_found`.' })
  deleteWeek(
    @CurrentUser() user: CurrentUserData,
    @Param('weekStartsOn') weekStartsOn: string,
  ): Promise<void> {
    return this.programme.deleteWeek(user.userId, weekStartsOn);
  }
}
