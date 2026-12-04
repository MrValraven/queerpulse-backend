import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBadGatewayResponse,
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
import type { Paginated } from '../common/pagination';
import { UserRole } from '../users/entities/user.entity';
import { AdminCinemaTakedownService } from './admin-cinema-takedown.service';
import type {
  AdminCinemaTitle,
  AdminCinemaTitleRow,
} from './admin-cinema-title-reader.service';
import { AdminCinemaTitlesService } from './admin-cinema-titles.service';
import type { CinemaPlaybackSession } from './cinema-response';
import {
  AdminCinemaTitlesQuery,
  CinemaTakedownDto,
  CreateCinemaTitleDto,
  UpdateCinemaTitleDto,
} from './dto/admin-cinema-title.dto';
import { AcceptsStorageKeys } from '../storage/accepts-storage-keys.decorator';

// The staff film editor. Maintainer: Moderator, Admin or the `editorial`
// staff grant. ActiveMemberGuard runs first so a suspended staff member is
// locked out. DELETE narrows to Admin (method `@Roles(Admin)` with an empty
// `@StaffRoles()`), since it destroys the film for good.
@Feature('cinema')
@ApiTags('Admin: Cinema')
@ApiCookieAuth()
@ApiUnauthorizedResponse({ description: 'Not authenticated.' })
@ApiForbiddenResponse({
  description:
    'Requires a moderator or admin role, or the `editorial` staff role.',
})
@Controller('admin/cinema/titles')
@UseGuards(ActiveMemberGuard, RolesOrStaffGuard)
@Roles(UserRole.Moderator, UserRole.Admin)
@StaffRoles('editorial')
export class AdminCinemaTitlesController {
  constructor(
    private readonly titles: AdminCinemaTitlesService,
    private readonly takedown: AdminCinemaTakedownService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'Every title, any status, newest edit first.' })
  @ApiOkResponse({ description: '`Paginated<AdminCinemaTitleRow>`.' })
  list(
    @Query() query: AdminCinemaTitlesQuery,
  ): Promise<Paginated<AdminCinemaTitleRow>> {
    return this.titles.list(query);
  }

  @Get(':id')
  @ApiOperation({ summary: 'One title in the film editor shape.' })
  @ApiOkResponse({ description: '`AdminCinemaTitle`.' })
  @ApiNotFoundResponse({ description: '`cinema_title_not_found`.' })
  get(@Param('id', ParseUUIDPipe) titleId: string): Promise<AdminCinemaTitle> {
    return this.titles.get(titleId);
  }

  @AcceptsStorageKeys('shared-upload')
  @Post()
  @ApiOperation({ summary: 'Create a draft title.' })
  @ApiCreatedResponse({ description: '`AdminCinemaTitle` (draft).' })
  @ApiConflictResponse({ description: '`cinema_slug_taken`.' })
  @ApiUnprocessableEntityResponse({
    description: '`cinema_upload_wrong_kind`.',
  })
  create(
    @CurrentUser() user: CurrentUserData,
    @Body() dto: CreateCinemaTitleDto,
  ): Promise<AdminCinemaTitle> {
    return this.titles.create(user, dto);
  }

  @AcceptsStorageKeys('shared-upload')
  @Patch(':id')
  @ApiOperation({ summary: 'Edit the fields sent; null clears a field.' })
  @ApiOkResponse({ description: '`AdminCinemaTitle`.' })
  @ApiNotFoundResponse({ description: '`cinema_title_not_found`.' })
  @ApiConflictResponse({ description: '`cinema_slug_taken`.' })
  @ApiUnprocessableEntityResponse({
    description: '`cinema_upload_wrong_kind`.',
  })
  update(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) titleId: string,
    @Body() dto: UpdateCinemaTitleDto,
  ): Promise<AdminCinemaTitle> {
    return this.titles.update(user, titleId, dto);
  }

  // A one-time Mux direct-upload URL; the browser PUTs the video straight to
  // Mux, so video bytes never pass through this backend.
  @Post(':id/upload')
  @ApiOperation({ summary: 'Mint a one-time Mux direct-upload URL.' })
  @ApiCreatedResponse({ description: '`CinemaMuxUpload`.' })
  @ApiNotFoundResponse({ description: '`cinema_title_not_found`.' })
  @ApiConflictResponse({ description: '`cinema_upload_already_processing`.' })
  @ApiBadGatewayResponse({ description: '`cinema_mux_unavailable`.' })
  requestUpload(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) titleId: string,
  ): Promise<{ uploadId: string; uploadUrl: string }> {
    return this.titles.requestUpload(user.userId, titleId);
  }

  @Post(':id/refresh')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Reconcile a title against the Mux API now.' })
  @ApiOkResponse({ description: '`AdminCinemaTitle`.' })
  @ApiNotFoundResponse({ description: '`cinema_title_not_found`.' })
  refresh(
    @Param('id', ParseUUIDPipe) titleId: string,
  ): Promise<AdminCinemaTitle> {
    return this.titles.refresh(titleId);
  }

  @Post(':id/preview')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary:
      'A staff playback session for any title with a playback id; records nothing.',
  })
  @ApiOkResponse({ description: '`CinemaPlaybackSession`, `isPreview: true`.' })
  @ApiNotFoundResponse({ description: '`cinema_title_not_found`.' })
  @ApiConflictResponse({
    description:
      '`cinema_title_removed` (taken down until restored) or `cinema_title_no_playable_asset`.',
  })
  @ApiBadGatewayResponse({ description: '`cinema_mux_unavailable`.' })
  preview(
    @Param('id', ParseUUIDPipe) titleId: string,
  ): Promise<CinemaPlaybackSession> {
    return this.titles.preview(titleId);
  }

  @Post(':id/publish')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Publish a ready title; keeps an earlier date.' })
  @ApiOkResponse({ description: '`AdminCinemaTitle`.' })
  @ApiNotFoundResponse({ description: '`cinema_title_not_found`.' })
  @ApiConflictResponse({
    description:
      '`cinema_title_removed`, `cinema_publish_not_ready`, `cinema_title_no_playable_asset` or `cinema_publish_missing_format`.',
  })
  publish(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) titleId: string,
  ): Promise<AdminCinemaTitle> {
    return this.titles.publish(user.userId, titleId);
  }

  @Post(':id/unpublish')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Unpublish a title (clears its publish date).' })
  @ApiOkResponse({ description: '`AdminCinemaTitle`.' })
  @ApiNotFoundResponse({ description: '`cinema_title_not_found`.' })
  unpublish(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) titleId: string,
  ): Promise<AdminCinemaTitle> {
    return this.titles.unpublish(user.userId, titleId);
  }

  @Post(':id/take-down')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Take a title down (reversible) and resolve its open reports; the video stays.',
  })
  @ApiOkResponse({ description: '`AdminCinemaTitle`.' })
  @ApiNotFoundResponse({ description: '`cinema_title_not_found`.' })
  @ApiConflictResponse({
    description:
      '`cinema_title_already_removed`, `cinema_takedown_report_mismatch` or `cinema_takedown_report_not_open`.',
  })
  takeDown(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) titleId: string,
    @Body() dto: CinemaTakedownDto,
  ): Promise<AdminCinemaTitle> {
    return this.takedown.takeDown(user.userId, titleId, dto);
  }

  @Post(':id/restore')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Restore a taken-down title.' })
  @ApiOkResponse({ description: '`AdminCinemaTitle`.' })
  @ApiNotFoundResponse({ description: '`cinema_title_not_found`.' })
  @ApiConflictResponse({
    description:
      '`cinema_title_not_removed` or `cinema_restore_filmmaker_withdrawn`.',
  })
  @ApiBadGatewayResponse({
    description:
      '`cinema_mux_unavailable`: minting a fresh playback id at Mux failed.',
  })
  restore(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) titleId: string,
  ): Promise<AdminCinemaTitle> {
    return this.takedown.restore(user.userId, titleId);
  }

  // Admin only: the method-level roles override the class, and the empty
  // @StaffRoles() drops the `editorial` grant, so RolesOrStaffGuard checks
  // the Admin role alone here.
  @Delete(':id')
  @Roles(UserRole.Admin)
  @StaffRoles()
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary:
      'Delete a title, its Mux assets and its caption files (Admin only).',
  })
  @ApiNoContentResponse({ description: 'The title was deleted.' })
  @ApiNotFoundResponse({ description: '`cinema_title_not_found`.' })
  remove(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) titleId: string,
  ): Promise<void> {
    return this.takedown.deleteTitle(user.userId, titleId);
  }
}
