import {
  Body,
  Controller,
  Delete,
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
import { AdminCinemaCaptionTracksService } from './admin-cinema-caption-tracks.service';
import { AdminCinemaCreditsService } from './admin-cinema-credits.service';
import type { AdminCinemaTitle } from './admin-cinema-title-reader.service';
import {
  CreateCinemaCaptionTrackDto,
  ReplaceCinemaCaptionFileDto,
  UpdateCinemaCaptionTrackDto,
} from './dto/admin-cinema-caption-track.dto';
import {
  CinemaCreditDto,
  CinemaCreditOrderDto,
  ReplaceCinemaContentNotesDto,
  UpdateCinemaCreditDto,
} from './dto/admin-cinema-credit.dto';
import { AcceptsStorageKeys } from '../storage/accepts-storage-keys.decorator';

/**
 * The parts of a film the editor changes one at a time: credits, content
 * notes and caption tracks. Every route answers the whole `AdminCinemaTitle`,
 * so the editor shows what is stored. Maintainer routes: Moderator, Admin or
 * the `editorial` grant.
 *
 * `createCaptionTrack` and `replaceCaptionFile` are marked
 * `@AcceptsStorageKeys('shared-upload')` (any maintainer edits any caption
 * track) and pair with `checkImageSlot` in the service.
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
export class AdminCinemaTitlePartsController {
  constructor(
    private readonly credits: AdminCinemaCreditsService,
    private readonly captionTracks: AdminCinemaCaptionTracksService,
  ) {}

  @Post('titles/:id/credits')
  @ApiOperation({ summary: 'Add a credit to a film.' })
  @ApiCreatedResponse({ description: 'The film, with the new credit.' })
  @ApiNotFoundResponse({ description: '`cinema_title_not_found`.' })
  @ApiConflictResponse({ description: '`cinema_credit_limit`.' })
  @ApiUnprocessableEntityResponse({
    description: '`cinema_persona_not_linkable`.',
  })
  addCredit(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) titleId: string,
    @Body() body: CinemaCreditDto,
  ): Promise<AdminCinemaTitle> {
    return this.credits.addCredit(user.userId, titleId, body);
  }

  @Patch('credits/:creditId')
  @ApiOperation({
    summary:
      'Change a credit. A new persona (or none) clears its identity tags.',
  })
  @ApiOkResponse({ description: 'The film.' })
  @ApiNotFoundResponse({
    description: '`cinema_credit_not_found`, `cinema_title_not_found`.',
  })
  @ApiUnprocessableEntityResponse({
    description: '`cinema_persona_not_linkable`.',
  })
  updateCredit(
    @CurrentUser() user: CurrentUserData,
    @Param('creditId', ParseUUIDPipe) creditId: string,
    @Body() body: UpdateCinemaCreditDto,
  ): Promise<AdminCinemaTitle> {
    return this.credits.updateCredit(user.userId, creditId, body);
  }

  @Delete('credits/:creditId')
  @ApiOperation({ summary: 'Remove a credit; the rest keep their order.' })
  @ApiOkResponse({ description: 'The film.' })
  @ApiNotFoundResponse({ description: '`cinema_credit_not_found`.' })
  removeCredit(
    @CurrentUser() user: CurrentUserData,
    @Param('creditId', ParseUUIDPipe) creditId: string,
  ): Promise<AdminCinemaTitle> {
    return this.credits.removeCredit(user.userId, creditId);
  }

  @Put('titles/:id/credit-order')
  @ApiOperation({ summary: 'Set the order of every credit of a film.' })
  @ApiOkResponse({ description: 'The film.' })
  @ApiNotFoundResponse({ description: '`cinema_title_not_found`.' })
  @ApiConflictResponse({ description: '`cinema_credit_order_mismatch`.' })
  reorderCredits(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) titleId: string,
    @Body() body: CinemaCreditOrderDto,
  ): Promise<AdminCinemaTitle> {
    return this.credits.reorderCredits(user.userId, titleId, body);
  }

  @Put('titles/:id/content-notes')
  @ApiOperation({ summary: "Replace a film's content notes." })
  @ApiOkResponse({ description: 'The film.' })
  @ApiNotFoundResponse({ description: '`cinema_title_not_found`.' })
  @ApiConflictResponse({ description: '`cinema_content_note_limit`.' })
  replaceContentNotes(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) titleId: string,
    @Body() body: ReplaceCinemaContentNotesDto,
  ): Promise<AdminCinemaTitle> {
    return this.credits.replaceContentNotes(user.userId, titleId, body);
  }

  @AcceptsStorageKeys('shared-upload')
  @Post('titles/:id/caption-tracks')
  @ApiOperation({ summary: 'Add a WebVTT caption track to a film.' })
  @ApiCreatedResponse({ description: 'The film, with the new track.' })
  @ApiNotFoundResponse({ description: '`cinema_title_not_found`.' })
  @ApiConflictResponse({
    description: '`cinema_caption_track_limit`, `cinema_caption_track_exists`.',
  })
  @ApiUnprocessableEntityResponse({
    description:
      '`cinema_upload_wrong_kind`, `cinema_captions_file_missing`, `cinema_captions_not_webvtt`.',
  })
  createCaptionTrack(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) titleId: string,
    @Body() body: CreateCinemaCaptionTrackDto,
  ): Promise<AdminCinemaTitle> {
    return this.captionTracks.createTrack(user, titleId, body);
  }

  @Patch('caption-tracks/:trackId')
  @ApiOperation({ summary: "Change a caption track's label or caption flag." })
  @ApiOkResponse({ description: 'The film.' })
  @ApiNotFoundResponse({ description: '`cinema_caption_track_not_found`.' })
  @ApiConflictResponse({ description: '`cinema_caption_track_exists`.' })
  updateCaptionTrack(
    @CurrentUser() user: CurrentUserData,
    @Param('trackId', ParseUUIDPipe) trackId: string,
    @Body() body: UpdateCinemaCaptionTrackDto,
  ): Promise<AdminCinemaTitle> {
    return this.captionTracks.updateTrack(user.userId, trackId, body);
  }

  @AcceptsStorageKeys('shared-upload')
  @Put('caption-tracks/:trackId/file')
  @ApiOperation({ summary: "Replace a caption track's WebVTT file." })
  @ApiOkResponse({ description: 'The film.' })
  @ApiNotFoundResponse({ description: '`cinema_caption_track_not_found`.' })
  @ApiUnprocessableEntityResponse({
    description:
      '`cinema_upload_wrong_kind`, `cinema_captions_file_missing`, `cinema_captions_not_webvtt`.',
  })
  replaceCaptionFile(
    @CurrentUser() user: CurrentUserData,
    @Param('trackId', ParseUUIDPipe) trackId: string,
    @Body() body: ReplaceCinemaCaptionFileDto,
  ): Promise<AdminCinemaTitle> {
    return this.captionTracks.replaceFile(user, trackId, body);
  }

  @Delete('caption-tracks/:trackId')
  @ApiOperation({ summary: 'Remove a caption track and its file.' })
  @ApiOkResponse({ description: 'The film.' })
  @ApiNotFoundResponse({ description: '`cinema_caption_track_not_found`.' })
  removeCaptionTrack(
    @CurrentUser() user: CurrentUserData,
    @Param('trackId', ParseUUIDPipe) trackId: string,
  ): Promise<AdminCinemaTitle> {
    return this.captionTracks.removeTrack(user.userId, trackId);
  }
}
