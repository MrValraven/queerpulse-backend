import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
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
import { ActiveMemberGuard } from '../auth/guards/active-member.guard';
import { Feature } from '../common/feature.decorator';
import { CinemaAccessGuard } from './cinema-access.guard';
import type { CinemaSubmissionMine } from './cinema-submission-response';
import {
  CinemaSubmissionsService,
  type CinemaTerms,
} from './cinema-submissions.service';
import { CreateCinemaSubmissionDto } from './dto/cinema-submission.dto';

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
      '`cinema_rights_not_confirmed`, `cinema_upload_wrong_kind` or `cinema_submission_persona_kind`.',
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
}
