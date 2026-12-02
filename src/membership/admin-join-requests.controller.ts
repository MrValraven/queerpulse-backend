import {
  Body,
  Controller,
  Get,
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
  CurrentUser,
  CurrentUserData,
} from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { ActiveMemberGuard } from '../auth/guards/active-member.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { QueueAssignmentDto } from '../common/queue-assignment.dto';
import { UserRole } from '../users/entities/user.entity';
import { BulkReviewJoinRequestsDto } from './dto/bulk-review-join-requests.dto';
import { ListJoinRequestsQuery } from './dto/list-join-requests.query';
import { ReviewJoinRequestDto } from './dto/review-join-request.dto';
import { SendWelcomeInviteEmailDto } from './dto/send-welcome-invite-email.dto';
import { SampleJoinRequestsQuery } from './dto/sample-join-requests.query';
import { UpdateJoinRequestNoteDto } from './dto/update-join-request-note.dto';
import { JoinRequestView } from './join-request-response';
import { JoinRequestsService } from './join-requests.service';
import {
  WelcomeEmailSendResult,
  WelcomeInviteService,
} from './welcome-invite.service';
import {
  ApiBadGatewayResponse,
  ApiConflictResponse,
  ApiCookieAuth,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';

/**
 * The moderator/admin review queue for public invite requests.
 *
 * Split out of `JoinRequestsController`, which also exposes the
 * UNAUTHENTICATED `POST /join-requests` a stranger uses to ask for an invite.
 * These four routes each carried their own `@UseGuards(...) @Roles(...)` pair
 * inside that same class, so the guarding was one forgotten decorator away
 * from publishing a privileged route to the world. Guarding at CLASS level (the
 * `AdminInvitesController` / `AdminVerificationController` shape) makes the
 * default for anything added here "staff only" instead of "public".
 *
 * TWO PATHS on purpose. `admin/join-requests` is the canonical one and matches
 * every other admin controller; `join-requests` is the legacy path the SPA
 * still calls. Both are served so this split needed no lockstep frontend
 * release. Once the SPA reads the admin paths, drop `'join-requests'` from the
 * array below and the public controller keeps the bare prefix to itself.
 */
@UseGuards(ActiveMemberGuard, RolesGuard)
@Roles(UserRole.Moderator, UserRole.Admin)
@ApiTags('Admin — Invite requests')
@ApiCookieAuth()
@ApiUnauthorizedResponse({ description: 'Authentication is required.' })
@ApiForbiddenResponse({ description: 'Requires a moderator or admin role.' })
@Controller(['admin/join-requests', 'join-requests'])
export class AdminJoinRequestsController {
  constructor(
    private readonly joinRequestsService: JoinRequestsService,
    private readonly welcomeInviteService: WelcomeInviteService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'List invite requests for the review queue' })
  @ApiOkResponse({ description: 'The invite request queue.' })
  list(
    @CurrentUser() user: CurrentUserData,
    @Query() query: ListJoinRequestsQuery,
  ): Promise<JoinRequestView[]> {
    return this.joinRequestsService.list(query.status, {
      source: query.source,
      cursor: query.cursor,
      limit: query.limit,
      sort: query.sort,
      // `me` is resolved here, from the session, so the wire never carries a
      // reviewer's id and one reviewer cannot ask what another is holding.
      assignedTo:
        query.assignedTo === 'me'
          ? user.userId
          : (query.assignedTo ?? undefined),
    });
  }

  @Post('bulk')
  @ApiOperation({
    summary: 'Approve, decline, or waitlist multiple invite requests',
  })
  @ApiOkResponse({ description: 'Per-item bulk review result.' })
  bulk(
    @CurrentUser() user: CurrentUserData,
    @Body() dto: BulkReviewJoinRequestsDto,
  ): Promise<{
    succeeded: string[];
    failed: { id: string; reason: string }[];
  }> {
    return this.joinRequestsService.bulkReview(
      dto.ids,
      user.userId,
      dto.status,
      dto.declineReason,
      dto.approvalReason,
      dto.approvalNote,
    );
  }

  @Get('sample')
  @ApiOperation({
    summary: 'A random sample of past decisions, for peer quality review',
  })
  @ApiOkResponse({ description: 'Sampled past invite-request decisions.' })
  sample(@Query() query: SampleJoinRequestsQuery): Promise<JoinRequestView[]> {
    return this.joinRequestsService.sample(query.n ?? 10);
  }

  /**
   * Re-mint the lapsed invite an approval already handed out.
   *
   * Addressed by the JOIN REQUEST id, never the invite code: the reviewer works
   * a queue of requests, and the member-facing `POST /invites/:code/resend` is
   * scoped to `{ code, inviterId }` — the inviter on an approval invite being
   * whichever reviewer approved it, so a second moderator picking the case up
   * gets a 404 there. Guarded at class level with the rest of this queue, so
   * moderators (who work it) can use it as well as admins.
   */
  @Post(':id/invite/reissue')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Reissue the expired invite from an approval' })
  @ApiOkResponse({ description: 'The request, with its refreshed invite.' })
  @ApiNotFoundResponse({
    description: 'No such request, or it never minted an invite.',
  })
  @ApiConflictResponse({
    description:
      'The invite was accepted or revoked, or is still valid — only an expired invite can be reissued.',
  })
  reissueInvite(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: CurrentUserData,
  ): Promise<JoinRequestView> {
    return this.joinRequestsService.reissueInvite(id, user.userId);
  }

  /**
   * Revoke the still-valid invite an approval minted.
   *
   * A link sent to the wrong place, or an approval that should be pulled back,
   * needs a lever. The member-facing revoke is scoped to the inviter (the
   * reviewer who approved), so a second moderator picking the case up could
   * not use it. Guarded at class level with the rest of this queue.
   */
  @Post(':id/invite/revoke')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Revoke the still-valid invite from an approval' })
  @ApiOkResponse({ description: 'The request, with its revoked invite.' })
  @ApiNotFoundResponse({
    description: 'No such request, or it never minted an invite.',
  })
  @ApiConflictResponse({
    description:
      'The invite was already accepted, revoked, or expired. Only a valid invite can be revoked.',
  })
  revokeInvite(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: CurrentUserData,
  ): Promise<JoinRequestView> {
    return this.joinRequestsService.revokeInvite(id, user.userId);
  }

  /**
   * Email the applicant their invite link through the published welcome
   * template. Only a reviewer's click triggers it; approving never does.
   *
   * The recipient is the address on the request, never one from the body. The
   * error body is `{ reason, message: reason }` with one of
   * `join_request_not_found` (404), `email_not_verified` (409, the applicant
   * never proved they hold the address), `invite_not_usable` (409),
   * `welcome_email_not_configured` (503), `welcome_email_rejected` (502) or
   * `welcome_email_unavailable` (503).
   *
   * The 200 body is `{ sent: true, welcomeEmailSendCount,
   * welcomeEmailLastSentAt }`: the send record as stored after this send, with
   * the timestamp in ISO 8601. Each click is a real send, and two concurrent
   * clicks share one Resend idempotency key, so they deliver and count one
   * email.
   */
  @Post(':id/invite/email')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Email the welcome message with the invite link' })
  @ApiOkResponse({
    description:
      'The email was accepted: `{ sent: true, welcomeEmailSendCount: number, welcomeEmailLastSentAt: string }`, the stored send count and the ISO 8601 time of the latest counted send.',
  })
  @ApiNotFoundResponse({ description: 'Reason `join_request_not_found`.' })
  @ApiConflictResponse({
    description:
      'Reason `email_not_verified`: the applicant never proved they hold the address, so nothing is sent until they file again with an email code. Reason `invite_not_usable`: no invite, or it is revoked, accepted or expired.',
  })
  @ApiBadGatewayResponse({
    description: 'Reason `welcome_email_rejected`: Resend refused the email.',
  })
  @ApiServiceUnavailableResponse({
    description:
      'Reason `welcome_email_not_configured` or `welcome_email_unavailable`.',
  })
  sendWelcomeEmail(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: CurrentUserData,
    @Body() dto: SendWelcomeInviteEmailDto,
  ): Promise<WelcomeEmailSendResult> {
    return this.welcomeInviteService.sendWelcomeEmail(
      id,
      user.userId,
      dto.locale,
    );
  }

  /**
   * Claim or release an invite request (OPS-04).
   *
   * The same route shape, body and semantics as
   * `PATCH /mod/reports/:id/assignment`: self-assign only, 409 when someone
   * else holds it, and release only what you hold (admins can override both,
   * so a queue cannot deadlock on a reviewer who left). Declared BEFORE
   * `PATCH :id` for the literal-before-parameterized reason the rest of this
   * repo's controllers follow, and guarded at class level with the rest of the
   * queue, because claiming is a workflow action for whoever works it.
   */
  @Patch(':id/assignment')
  @ApiOperation({ summary: 'Claim or release an invite request' })
  @ApiOkResponse({ description: 'The updated invite request.' })
  @ApiNotFoundResponse({ description: 'The invite request does not exist.' })
  @ApiConflictResponse({
    description:
      'Already claimed by another reviewer, or it changed while you were acting on it.',
  })
  setAssignment(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: CurrentUserData,
    @Body() dto: QueueAssignmentDto,
  ): Promise<JoinRequestView> {
    return this.joinRequestsService.setAssignment(
      id,
      user.userId,
      user.role,
      dto.assign,
    );
  }

  /**
   * Write, replace or clear the staff-only internal note on a DECLINED
   * request. An empty `note` clears it. The note is shown to the review queue
   * and to nobody else: the applicant's status page maps its own narrow view
   * and never reads it.
   *
   * Declared BEFORE `PATCH :id` for the same literal-before-parameterized
   * reason as `:id/assignment`, and guarded at class level with the rest of
   * the queue, so any reviewer working it can annotate a decline.
   */
  @Patch(':id/note')
  @ApiOperation({ summary: 'Set the internal note on a declined request' })
  @ApiOkResponse({ description: 'The updated invite request.' })
  @ApiNotFoundResponse({ description: 'The invite request does not exist.' })
  @ApiConflictResponse({
    description: 'Only a declined invite request can carry an internal note.',
  })
  updateNote(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: CurrentUserData,
    @Body() dto: UpdateJoinRequestNoteDto,
  ): Promise<JoinRequestView> {
    return this.joinRequestsService.updateInternalNote(
      id,
      user.userId,
      dto.note,
    );
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Approve or decline an invite request' })
  @ApiOkResponse({ description: 'The updated invite request.' })
  @ApiNotFoundResponse({ description: 'The invite request does not exist.' })
  @ApiConflictResponse({
    description: 'The invite request has already been reviewed.',
  })
  review(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: CurrentUserData,
    @Body() dto: ReviewJoinRequestDto,
  ): Promise<JoinRequestView> {
    return this.joinRequestsService.review(
      id,
      user.userId,
      dto.status,
      dto.declineReason,
      dto.approvalReason,
      dto.approvalNote,
    );
  }
}
