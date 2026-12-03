import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseEnumPipe,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiConflictResponse,
  ApiCookieAuth,
  ApiForbiddenResponse,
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
import { UserRole } from '../users/entities/user.entity';
import { CreateLandingFeatureDto } from './dto/create-landing-feature.dto';
import { ReorderLandingFeaturesDto } from './dto/reorder-landing-features.dto';
import { UpdateLandingFeatureDto } from './dto/update-landing-feature.dto';
import { LandingSection } from './entities/landing-feature.entity';
import { LandingService } from './landing.service';

/**
 * Admin CRUD + reorder over the landing-page feature slots: the roster per
 * section (active AND inactive, with a live eligibility flag), the
 * eligible-target picker, and create/update/reorder/delete.
 *
 * Deliberately NOT `@LockdownExempt()`, mirroring `AdminCommunitiesController`
 * / `AdminMembersController`: nothing here can lift a lockdown, so this
 * surface should go dark with everything else.
 */
@UseGuards(ActiveMemberGuard, RolesOrStaffGuard)
@Roles(UserRole.Admin)
@StaffRoles('editorial', 'cultural_producer')
@ApiTags('Admin — Landing')
@ApiCookieAuth('access_token')
@ApiUnauthorizedResponse({ description: 'Not authenticated.' })
@ApiForbiddenResponse({
  description: 'Requires the admin role, or the `editorial` staff role.',
})
@Controller('admin/landing')
export class AdminLandingController {
  constructor(private readonly landing: LandingService) {}

  @ApiOperation({
    summary:
      'List every landing feature in a section (active and inactive), with live eligibility.',
  })
  @ApiOkResponse({ description: 'The section’s feature rows.' })
  @ApiBadRequestResponse({ description: 'Missing or invalid section.' })
  @Get('features')
  listFeatures(
    @Query('section', new ParseEnumPipe(LandingSection))
    section: LandingSection,
  ) {
    return this.landing.listAdminFeatures(section);
  }

  @ApiOperation({
    summary:
      'List entities eligible to be featured in a section that are not already featured there.',
  })
  @ApiOkResponse({
    description: 'The eligible targets, optionally narrowed by search.',
  })
  @ApiBadRequestResponse({ description: 'Missing or invalid section.' })
  @Get('eligible')
  listEligible(
    @Query('section', new ParseEnumPipe(LandingSection))
    section: LandingSection,
    @Query('search') search?: string,
  ) {
    return this.landing.listEligible(section, search);
  }

  @ApiOperation({ summary: 'Create a landing feature.' })
  @ApiOkResponse({ description: 'The created feature.' })
  @ApiBadRequestResponse({
    description: 'Malformed copy, or the target is not currently eligible.',
  })
  @ApiConflictResponse({
    description: 'This target is already featured in this section.',
  })
  @Post('features')
  createFeature(
    @CurrentUser() currentUser: CurrentUserData,
    @Body() dto: CreateLandingFeatureDto,
  ) {
    return this.landing.createFeature(currentUser.userId, dto);
  }

  // Declared before ':id' so 'reorder' is not captured as an id param; same
  // precedent as 'flagged' in `AdminMembersController`.
  @ApiOperation({
    summary: 'Rewrite the position of every feature in a section.',
  })
  @ApiOkResponse({ description: 'The section’s features in their new order.' })
  @ApiBadRequestResponse({
    description:
      'orderedIds is not exactly the current set of feature ids for the section.',
  })
  @Patch('features/reorder')
  reorderFeatures(
    @CurrentUser() currentUser: CurrentUserData,
    @Body() dto: ReorderLandingFeaturesDto,
  ) {
    return this.landing.reorderFeatures(dto, currentUser.userId);
  }

  @ApiOperation({
    summary:
      "Update a feature's copy and active flag, and a member slot's homepage photo and framing.",
    description:
      "On a member slot, `photo: null` makes the homepage photo a fresh copy of the member's own profile photo, replacing a staff upload. Activating a member slot with no homepage photo copies the profile photo too.",
  })
  @ApiOkResponse({ description: 'The updated feature.' })
  @ApiBadRequestResponse({
    description:
      'Malformed copy (`landing_quote_required`, `landing_subtitle_too_long`, ...), a photo without consent (`landing_photo_consent_required`), a missing upload (`landing_photo_upload_missing`), or a photo or framing on a non-member slot (`landing_override_member_only`).',
  })
  @ApiForbiddenResponse({
    description:
      'The photo is not a work image the caller uploaded (`landing_photo_not_yours`).',
  })
  @ApiNotFoundResponse({
    description: 'Landing feature not found (`landing_feature_not_found`).',
  })
  @Patch('features/:id')
  updateFeature(
    @CurrentUser() currentUser: CurrentUserData,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateLandingFeatureDto,
  ) {
    return this.landing.updateFeature(id, dto, currentUser.userId);
  }

  @ApiOperation({ summary: 'Delete a landing feature.' })
  @ApiOkResponse({ description: 'The feature was deleted.' })
  @ApiNotFoundResponse({ description: 'Landing feature not found.' })
  @Delete('features/:id')
  deleteFeature(
    @CurrentUser() currentUser: CurrentUserData,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.landing.deleteFeature(id, currentUser.userId);
  }
}
