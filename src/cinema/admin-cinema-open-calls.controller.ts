import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import {
  ApiConflictResponse,
  ApiCookieAuth,
  ApiCreatedResponse,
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
import { StaffRoles } from '../auth/decorators/staff-roles.decorator';
import { ActiveMemberGuard } from '../auth/guards/active-member.guard';
import { RolesOrStaffGuard } from '../auth/guards/roles-or-staff.guard';
import { Feature } from '../common/feature.decorator';
import { UserRole } from '../users/entities/user.entity';
import {
  AdminCinemaOpenCallsService,
  type AdminCinemaOpenCall,
} from './admin-cinema-open-calls.service';
import {
  CreateCinemaOpenCallDto,
  UpdateCinemaOpenCallDto,
} from './dto/admin-cinema-open-call.dto';

/**
 * Staff authoring of Cinema open calls. Moderator, Admin and the `editorial`
 * grant (Cinema Maintainer).
 *
 *   GET    /admin/cinema/open-calls                -> AdminCinemaOpenCall[] (deadline desc)
 *   POST   /admin/cinema/open-calls                -> AdminCinemaOpenCall (201, draft)
 *   PATCH  /admin/cinema/open-calls/:id            -> AdminCinemaOpenCall
 *   POST   /admin/cinema/open-calls/:id/publish    -> AdminCinemaOpenCall (200)
 *   POST   /admin/cinema/open-calls/:id/unpublish  -> AdminCinemaOpenCall (200)
 *   DELETE /admin/cinema/open-calls/:id            -> 204 (drafts only)
 */
@Feature('cinema')
@ApiTags('Admin: Cinema')
@ApiCookieAuth()
@ApiUnauthorizedResponse({ description: 'Not authenticated.' })
@ApiForbiddenResponse({
  description: 'Requires a moderator or admin role, or the editorial grant.',
})
@Controller('admin/cinema/open-calls')
@UseGuards(ActiveMemberGuard, RolesOrStaffGuard)
@Roles(UserRole.Moderator, UserRole.Admin)
@StaffRoles('editorial')
export class AdminCinemaOpenCallsController {
  constructor(private readonly openCalls: AdminCinemaOpenCallsService) {}

  @Get()
  @ApiOperation({ summary: 'Every open call, latest deadline first.' })
  @ApiOkResponse({ description: '`AdminCinemaOpenCall[]`.' })
  list(): Promise<AdminCinemaOpenCall[]> {
    return this.openCalls.list();
  }

  @Post()
  @ApiOperation({ summary: 'Create an open call as a draft.' })
  @ApiCreatedResponse({ description: 'The draft `AdminCinemaOpenCall`.' })
  @ApiConflictResponse({ description: '`cinema_slug_taken`.' })
  create(
    @CurrentUser() user: CurrentUserData,
    @Body() dto: CreateCinemaOpenCallDto,
  ): Promise<AdminCinemaOpenCall> {
    return this.openCalls.create(user.userId, dto);
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Change any subset of an open call.' })
  @ApiOkResponse({ description: 'The updated `AdminCinemaOpenCall`.' })
  @ApiNotFoundResponse({ description: '`cinema_open_call_not_found`.' })
  @ApiConflictResponse({ description: '`cinema_slug_taken`.' })
  update(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) openCallId: string,
    @Body() dto: UpdateCinemaOpenCallDto,
  ): Promise<AdminCinemaOpenCall> {
    return this.openCalls.update(user.userId, openCallId, dto);
  }

  @Post(':id/publish')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Publish an open call whose deadline is ahead.' })
  @ApiOkResponse({ description: 'The published `AdminCinemaOpenCall`.' })
  @ApiNotFoundResponse({ description: '`cinema_open_call_not_found`.' })
  @ApiConflictResponse({ description: '`cinema_open_call_deadline_past`.' })
  publish(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) openCallId: string,
  ): Promise<AdminCinemaOpenCall> {
    return this.openCalls.publish(user.userId, openCallId);
  }

  @Post(':id/unpublish')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Unpublish an open call; submissions naming it stay.',
  })
  @ApiOkResponse({ description: 'The draft `AdminCinemaOpenCall`.' })
  @ApiNotFoundResponse({ description: '`cinema_open_call_not_found`.' })
  unpublish(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) openCallId: string,
  ): Promise<AdminCinemaOpenCall> {
    return this.openCalls.unpublish(user.userId, openCallId);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Delete a draft open call.' })
  @ApiNoContentResponse({ description: 'Open call deleted.' })
  @ApiNotFoundResponse({ description: '`cinema_open_call_not_found`.' })
  @ApiConflictResponse({ description: '`cinema_open_call_not_draft`.' })
  remove(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) openCallId: string,
  ): Promise<void> {
    return this.openCalls.remove(user.userId, openCallId);
  }
}
