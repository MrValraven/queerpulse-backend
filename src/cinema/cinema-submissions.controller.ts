import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBadGatewayResponse,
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
import { Throttle, seconds } from '@nestjs/throttler';
import {
  CurrentUser,
  CurrentUserData,
} from '../auth/decorators/current-user.decorator';
import { ActiveMemberGuard } from '../auth/guards/active-member.guard';
import { Feature } from '../common/feature.decorator';
import { UserPresignThrottlerGuard } from '../storage/user-presign-throttler.guard';
import { CinemaAccessGuard } from './cinema-access.guard';
import type { CinemaSubmissionMine } from './cinema-submission-response';
import {
  CinemaSubmissionsService,
  type CinemaSubmissionVideoUpload,
  type CinemaTerms,
} from './cinema-submissions.service';
import {
  CinemaSubmissionVideoUploadDto,
  CreateCinemaSubmissionDto,
  UpdateCinemaSubmissionScreenerDto,
} from './dto/cinema-submission.dto';

/**
 * Member submissions (Granted). The submission body holds a screener URL and
 * notes, so these routes stay out of the request log and Sentry bodies
 * (`cinema-request-log.ts`).
 */
@Feature('cinema')
@ApiTags('Cinema')
@ApiCookieAuth()
@ApiUnauthorizedResponse({ description: 'Not authenticated.' })
@ApiForbiddenResponse({ description: '`cinema_access_required`.' })
@Controller('cinema/submissions')
@UseGuards(ActiveMemberGuard, CinemaAccessGuard)
export class CinemaSubmissionsController {
  constructor(private readonly submissions: CinemaSubmissionsService) {}

  @Get('terms')
  @ApiOperation({
    summary: 'The current screening agreement text a submission confirms.',
  })
  @ApiOkResponse({ description: '`CinemaTerms`.' })
  getTerms(): CinemaTerms {
    return this.submissions.getTerms();
  }

  @Post()
  @ApiOperation({
    summary: 'Submits a film, saving the rights warranty and terms version.',
  })
  @ApiCreatedResponse({ description: '`CinemaSubmissionMine`.' })
  @ApiUnprocessableEntityResponse({
    description:
      '`cinema_rights_not_confirmed`, `cinema_screener_url_required`, `cinema_upload_wrong_kind`, `cinema_submission_persona_required` or `cinema_submission_persona_kind`.',
  })
  @ApiConflictResponse({
    description:
      '`cinema_terms_version_outdated`, `cinema_open_call_closed` or `cinema_submission_limit`.',
  })
  @ApiNotFoundResponse({ description: '`cinema_open_call_not_found`.' })
  create(
    @CurrentUser() user: CurrentUserData,
    @Body() dto: CreateCinemaSubmissionDto,
  ): Promise<CinemaSubmissionMine> {
    return this.submissions.create(user.userId, dto);
  }

  @Get('mine')
  @ApiOperation({ summary: 'The caller submissions, newest first.' })
  @ApiOkResponse({ description: '`CinemaSubmissionMine[]`.' })
  listMine(
    @CurrentUser() user: CurrentUserData,
  ): Promise<CinemaSubmissionMine[]> {
    return this.submissions.listMine(user.userId);
  }

  @Post(':id/withdraw')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Withdraws a submission. An accepted one takes its film down at once.',
  })
  @ApiOkResponse({ description: '`CinemaSubmissionMine`.' })
  @ApiNotFoundResponse({ description: '`cinema_submission_not_found`.' })
  @ApiConflictResponse({ description: '`cinema_submission_not_withdrawable`.' })
  withdraw(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) submissionId: string,
  ): Promise<CinemaSubmissionMine> {
    return this.submissions.withdraw(user.userId, submissionId);
  }

  // The answer carries a signed upload URL: never cached, and minted at
  // most 10 times an hour per member.
  @Post(':id/video-upload')
  @HttpCode(HttpStatus.CREATED)
  @Header('Cache-Control', 'no-store')
  @UseGuards(UserPresignThrottlerGuard)
  @Throttle({ default: { limit: 10, ttl: seconds(3600) } })
  @ApiOperation({
    summary:
      'Mints a 24 hour upload for the film file of one of the caller open submissions.',
  })
  @ApiCreatedResponse({ description: '`CinemaMuxUpload`.' })
  @ApiNotFoundResponse({ description: '`cinema_submission_not_found`.' })
  @ApiConflictResponse({
    description:
      '`cinema_submission_video_locked` or `cinema_upload_already_processing`.',
  })
  @ApiUnprocessableEntityResponse({
    description: '`cinema_video_wrong_type` or `cinema_video_too_large`.',
  })
  @ApiBadGatewayResponse({ description: '`cinema_mux_unavailable`.' })
  requestVideoUpload(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) submissionId: string,
    @Body() dto: CinemaSubmissionVideoUploadDto,
  ): Promise<CinemaSubmissionVideoUpload> {
    return this.submissions.requestVideoUpload(user.userId, submissionId, dto);
  }

  @Patch(':id/screener')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Sets or replaces the screener link of one of the caller open submissions.',
  })
  @ApiOkResponse({ description: '`CinemaSubmissionMine`.' })
  @ApiNotFoundResponse({ description: '`cinema_submission_not_found`.' })
  @ApiConflictResponse({ description: '`cinema_submission_video_locked`.' })
  updateScreener(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) submissionId: string,
    @Body() dto: UpdateCinemaSubmissionScreenerDto,
  ): Promise<CinemaSubmissionMine> {
    return this.submissions.updateScreener(user.userId, submissionId, dto);
  }
}
