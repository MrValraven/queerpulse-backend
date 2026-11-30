import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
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
import { Feature } from '../common/feature.decorator';
import type { Paginated } from '../common/pagination';
import { UserRole } from '../users/entities/user.entity';
import { AdminCinemaSubmissionsService } from './admin-cinema-submissions.service';
import type {
  AdminCinemaSubmission,
  AdminCinemaSubmissionRow,
} from './cinema-submission-response';
import {
  AcceptCinemaSubmissionDto,
  AdminCinemaSubmissionsQuery,
  DeclineCinemaSubmissionDto,
  SetCinemaSubmissionStatusDto,
} from './dto/admin-cinema-submission.dto';

/**
 * The Cinema submissions queue for staff. Maintainer: Moderator, Admin or the `editorial`
 * staff grant.
 *
 *   GET  /admin/cinema/submissions?status=&page=   -> Paginated<AdminCinemaSubmissionRow>
 *   GET  /admin/cinema/submissions/:id             -> AdminCinemaSubmission
 *   POST /admin/cinema/submissions/:id/status      -> AdminCinemaSubmission (200)
 *   POST /admin/cinema/submissions/:id/accept      -> AdminCinemaSubmission (200)
 *   POST /admin/cinema/submissions/:id/decline     -> AdminCinemaSubmission (200)
 */
@Feature('cinema')
@ApiTags('Admin: Cinema')
@ApiCookieAuth()
@ApiUnauthorizedResponse({ description: 'Not authenticated.' })
@ApiForbiddenResponse({
  description:
    'Requires a moderator or admin role, or the `editorial` staff role.',
})
@Controller('admin/cinema/submissions')
@UseGuards(ActiveMemberGuard, RolesOrStaffGuard)
@Roles(UserRole.Moderator, UserRole.Admin)
@StaffRoles('editorial')
export class AdminCinemaSubmissionsController {
  constructor(private readonly submissions: AdminCinemaSubmissionsService) {}

  @Get()
  @ApiOperation({
    summary:
      'Submissions, 20 a page. Open statuses read oldest first, the rest newest first.',
  })
  @ApiOkResponse({ description: '`Paginated<AdminCinemaSubmissionRow>`.' })
  list(
    @Query() query: AdminCinemaSubmissionsQuery,
  ): Promise<Paginated<AdminCinemaSubmissionRow>> {
    return this.submissions.list(query);
  }

  @Get(':id')
  @ApiOperation({ summary: 'One submission with everything staff review.' })
  @ApiOkResponse({ description: '`AdminCinemaSubmission`.' })
  @ApiNotFoundResponse({ description: '`cinema_submission_not_found`.' })
  get(@Param('id') submissionId: string): Promise<AdminCinemaSubmission> {
    return this.submissions.get(submissionId);
  }

  @Post(':id/status')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Move an open submission to received or in review.',
  })
  @ApiOkResponse({ description: '`AdminCinemaSubmission`.' })
  @ApiNotFoundResponse({ description: '`cinema_submission_not_found`.' })
  @ApiConflictResponse({ description: '`cinema_submission_not_open`.' })
  setStatus(
    @CurrentUser() user: CurrentUserData,
    @Param('id') submissionId: string,
    @Body() dto: SetCinemaSubmissionStatusDto,
  ): Promise<AdminCinemaSubmission> {
    return this.submissions.setStatus(user.userId, submissionId, dto);
  }

  @Post(':id/accept')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Accept an open submission, optionally with a draft title prefilled from it.',
  })
  @ApiOkResponse({ description: '`AdminCinemaSubmission`.' })
  @ApiNotFoundResponse({ description: '`cinema_submission_not_found`.' })
  @ApiConflictResponse({ description: '`cinema_submission_not_open`.' })
  accept(
    @CurrentUser() user: CurrentUserData,
    @Param('id') submissionId: string,
    @Body() dto: AcceptCinemaSubmissionDto,
  ): Promise<AdminCinemaSubmission> {
    return this.submissions.accept(user, submissionId, dto);
  }

  @Post(':id/decline')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Decline an open submission with a note the submitter reads.',
  })
  @ApiOkResponse({ description: '`AdminCinemaSubmission`.' })
  @ApiNotFoundResponse({ description: '`cinema_submission_not_found`.' })
  @ApiConflictResponse({ description: '`cinema_submission_not_open`.' })
  decline(
    @CurrentUser() user: CurrentUserData,
    @Param('id') submissionId: string,
    @Body() dto: DeclineCinemaSubmissionDto,
  ): Promise<AdminCinemaSubmission> {
    return this.submissions.decline(user.userId, submissionId, dto);
  }
}
