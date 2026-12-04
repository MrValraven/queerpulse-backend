import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import {
  CurrentUser,
  CurrentUserData,
} from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { StaffRoles } from '../auth/decorators/staff-roles.decorator';
import { ActiveMemberGuard } from '../auth/guards/active-member.guard';
import { RolesOrStaffGuard } from '../auth/guards/roles-or-staff.guard';
import { UserRole } from '../users/entities/user.entity';
import { ChangemakersService } from './changemakers.service';
import { CreateChangemakerDto } from './dto/create-changemaker.dto';
import { PublishChangemakerDto } from './dto/publish-changemaker.dto';
import { UpdateChangemakerDto } from './dto/update-changemaker.dto';
import { UpdateDirectoryStatsDto } from './dto/update-directory-stats.dto';
import {
  ApiConflictResponse,
  ApiCookieAuth,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { AcceptsStorageKeys } from '../storage/accepts-storage-keys.decorator';

@UseGuards(ActiveMemberGuard, RolesOrStaffGuard)
@Roles(UserRole.Admin)
@StaffRoles('partnerships')
@ApiTags('Admin — Changemakers')
@ApiCookieAuth()
@ApiUnauthorizedResponse({ description: 'Not authenticated.' })
@ApiForbiddenResponse({
  description: 'Requires the admin role, or the `partnerships` staff role.',
})
@Controller('admin/changemakers')
export class AdminChangemakersController {
  constructor(private readonly changemakers: ChangemakersService) {}

  @Get()
  @ApiOperation({
    summary: 'List all changemaker profiles (drafts included) for admins.',
  })
  @ApiOkResponse({
    description: 'Every changemaker profile, draft or published.',
  })
  list() {
    return this.changemakers.listAdmin();
  }

  // Declared before ':id' so 'stats' is not captured as an id param.
  @Patch('stats')
  @ApiOperation({ summary: 'Update the directory-wide changemaker stats.' })
  @ApiOkResponse({ description: 'The recomputed directory stats.' })
  updateStats(@Body() dto: UpdateDirectoryStatsDto) {
    return this.changemakers.updateStats(dto);
  }

  @AcceptsStorageKeys('shared-upload')
  @Post()
  @ApiOperation({ summary: 'Create a new (draft) changemaker profile.' })
  @ApiCreatedResponse({ description: 'The created draft changemaker profile.' })
  @ApiConflictResponse({
    description: 'Could not allocate a unique changemaker slug.',
  })
  create(
    @CurrentUser() user: CurrentUserData,
    @Body() dto: CreateChangemakerDto,
  ) {
    return this.changemakers.create(user.userId, dto);
  }

  @AcceptsStorageKeys('shared-upload')
  @Patch(':id')
  @ApiOperation({ summary: 'Update a changemaker profile by id.' })
  @ApiOkResponse({ description: 'The updated changemaker profile.' })
  @ApiNotFoundResponse({ description: 'No changemaker exists for this id.' })
  update(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateChangemakerDto,
  ) {
    return this.changemakers.update(user.userId, id, dto);
  }

  @Patch(':id/publish')
  @ApiOperation({ summary: 'Publish or unpublish a changemaker profile.' })
  @ApiOkResponse({
    description: 'The changemaker profile with its new status.',
  })
  @ApiNotFoundResponse({ description: 'No changemaker exists for this id.' })
  publish(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: PublishChangemakerDto,
  ) {
    return this.changemakers.setPublished(id, body.published);
  }

  @Delete(':id')
  @ApiOperation({ summary: 'Delete a changemaker profile by id.' })
  @ApiOkResponse({ description: 'The changemaker profile was deleted.' })
  @ApiNotFoundResponse({ description: 'No changemaker exists for this id.' })
  remove(@Param('id', ParseUUIDPipe) id: string) {
    return this.changemakers.remove(id);
  }
}
