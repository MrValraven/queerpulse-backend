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
  Put,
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
import { AdminCinemaCollectionsService } from './admin-cinema-collections.service';
import {
  type AdminCinemaCollection,
  CinemaCollectionOrderDto,
  CreateCinemaCollectionDto,
  ReplaceCinemaCollectionCuratorsDto,
  ReplaceCinemaCollectionTitlesDto,
  UpdateCinemaCollectionDto,
} from './dto/admin-cinema-collection.dto';
import { AcceptsStorageKeys } from '../storage/accepts-storage-keys.decorator';

/**
 * Cinema collections for the staff who maintain Cinema: Moderator, Admin and
 * the `editorial` grant. `collection-order` is its own path, so no `:id` route
 * can swallow it. `create` and `update` are marked
 * `@AcceptsStorageKeys('shared-upload')` (staff re-save each other's covers),
 * paired with `checkImageSlot` in the service.
 */
@Feature('cinema')
@ApiTags('Admin: Cinema')
@ApiCookieAuth()
@ApiUnauthorizedResponse({ description: 'Not authenticated.' })
@ApiForbiddenResponse({
  description: 'Requires a moderator or admin role, or the editorial grant.',
})
@Controller('admin/cinema')
@UseGuards(ActiveMemberGuard, RolesOrStaffGuard)
@Roles(UserRole.Moderator, UserRole.Admin)
@StaffRoles('editorial')
export class AdminCinemaCollectionsController {
  constructor(private readonly collections: AdminCinemaCollectionsService) {}

  @Get('collections')
  @ApiOperation({ summary: 'Every collection by position, drafts included.' })
  @ApiOkResponse({ description: '`AdminCinemaCollection[]`.' })
  list(): Promise<AdminCinemaCollection[]> {
    return this.collections.list();
  }

  @AcceptsStorageKeys('shared-upload')
  @Post('collections')
  @ApiOperation({ summary: 'Create a draft collection at the last position.' })
  @ApiCreatedResponse({ description: '`AdminCinemaCollection`.' })
  @ApiConflictResponse({ description: '`cinema_slug_taken`.' })
  @ApiUnprocessableEntityResponse({
    description: '`cinema_upload_wrong_kind`.',
  })
  create(
    @CurrentUser() user: CurrentUserData,
    @Body() body: CreateCinemaCollectionDto,
  ): Promise<AdminCinemaCollection> {
    return this.collections.create(user, body);
  }

  @AcceptsStorageKeys('shared-upload')
  @Patch('collections/:id')
  @ApiOperation({ summary: 'Edit a collection; a field left out stays.' })
  @ApiOkResponse({ description: '`AdminCinemaCollection`.' })
  @ApiNotFoundResponse({ description: '`cinema_collection_not_found`.' })
  @ApiConflictResponse({ description: '`cinema_slug_taken`.' })
  @ApiUnprocessableEntityResponse({
    description: '`cinema_upload_wrong_kind`.',
  })
  update(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) collectionId: string,
    @Body() body: UpdateCinemaCollectionDto,
  ): Promise<AdminCinemaCollection> {
    return this.collections.update(user, collectionId, body);
  }

  @Put('collections/:id/titles')
  @ApiOperation({
    summary: 'Replace the films in a collection; array order is position.',
  })
  @ApiOkResponse({ description: '`AdminCinemaCollection`.' })
  @ApiNotFoundResponse({
    description: '`cinema_collection_not_found`, `cinema_title_not_found`.',
  })
  @ApiUnprocessableEntityResponse({
    description: '`cinema_why_curator_not_curating`.',
  })
  replaceTitles(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) collectionId: string,
    @Body() body: ReplaceCinemaCollectionTitlesDto,
  ): Promise<AdminCinemaCollection> {
    return this.collections.replaceTitles(user.userId, collectionId, body);
  }

  @Put('collections/:id/curators')
  @ApiOperation({
    summary: 'Replace the curators of a collection; array order is position.',
  })
  @ApiOkResponse({ description: '`AdminCinemaCollection`.' })
  @ApiNotFoundResponse({ description: '`cinema_collection_not_found`.' })
  @ApiUnprocessableEntityResponse({
    description:
      '`cinema_persona_not_linkable`, `cinema_curator_persona_kind`.',
  })
  replaceCurators(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) collectionId: string,
    @Body() body: ReplaceCinemaCollectionCuratorsDto,
  ): Promise<AdminCinemaCollection> {
    return this.collections.replaceCurators(user.userId, collectionId, body);
  }

  @Put('collection-order')
  @ApiOperation({ summary: 'Set the order of every collection.' })
  @ApiOkResponse({ description: '`AdminCinemaCollection[]`, new order.' })
  @ApiConflictResponse({ description: '`cinema_collection_order_mismatch`.' })
  reorder(
    @CurrentUser() user: CurrentUserData,
    @Body() body: CinemaCollectionOrderDto,
  ): Promise<AdminCinemaCollection[]> {
    return this.collections.reorder(user.userId, body);
  }

  @Post('collections/:id/publish')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Publish a collection that holds a watchable film.',
  })
  @ApiOkResponse({ description: '`AdminCinemaCollection`.' })
  @ApiNotFoundResponse({ description: '`cinema_collection_not_found`.' })
  @ApiConflictResponse({ description: '`cinema_collection_publish_empty`.' })
  publish(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) collectionId: string,
  ): Promise<AdminCinemaCollection> {
    return this.collections.publish(user.userId, collectionId);
  }

  @Post('collections/:id/unpublish')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Return a collection to draft.' })
  @ApiOkResponse({ description: '`AdminCinemaCollection`.' })
  @ApiNotFoundResponse({ description: '`cinema_collection_not_found`.' })
  unpublish(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) collectionId: string,
  ): Promise<AdminCinemaCollection> {
    return this.collections.unpublish(user.userId, collectionId);
  }

  @Delete('collections/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Delete a draft collection.' })
  @ApiNoContentResponse({ description: 'Collection deleted.' })
  @ApiNotFoundResponse({ description: '`cinema_collection_not_found`.' })
  @ApiConflictResponse({ description: '`cinema_collection_not_draft`.' })
  remove(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) collectionId: string,
  ): Promise<void> {
    return this.collections.remove(user.userId, collectionId);
  }
}
