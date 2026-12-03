import {
  Body,
  Controller,
  Get,
  Header,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { Throttle, seconds } from '@nestjs/throttler';
import {
  CurrentUser,
  CurrentUserData,
} from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { StaffRoles } from '../auth/decorators/staff-roles.decorator';
import { ActiveMemberGuard } from '../auth/guards/active-member.guard';
import { RolesOrStaffGuard } from '../auth/guards/roles-or-staff.guard';
import { Feature } from '../common/feature.decorator';
import { QueueAssignmentDto } from '../common/queue-assignment.dto';
import { UserRole } from '../users/entities/user.entity';
import { CreatePartnerApplicationDto } from './dto/create-partner-application.dto';
import { ListPartnerApplicationsQuery } from './dto/list-partner-applications.query';
import { ListPartnersQuery } from './dto/list-partners.query';
import { TriagePartnerApplicationDto } from './dto/triage-partner-application.dto';
import { UpdatePartnerAdminDto } from './dto/update-partner-admin.dto';
import {
  PARTNER_APPLICATION_THROTTLE_LIMIT,
  PARTNER_APPLICATION_THROTTLE_TTL_SECONDS,
} from './partners.constants';
import { PartnersService } from './partners.service';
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

/**
 * Both cache headers of the partner reads: nothing stores a member response.
 * `private` bars a shared cache and `no-store` bars holding it anywhere, so no
 * CDN can hand one member's answer to the next caller.
 */
const MEMBER_ONLY_READ_CACHE = 'private, no-store';

// Partner directory: approved partners only, for active members only since
// 2026-12-02. The class-level `ActiveMemberGuard` covers both reads and no
// handler carries `@Public()`, so a signed-out caller gets the global
// `JwtAuthGuard`'s 401 and a signed-in account that is not active gets the
// coded 403 `ACTIVE_MEMBERSHIP_REQUIRED`. The frontend gates
// `/about/partners` and `/about/partners/:slug` to match.
//
// Nothing here is caller-specific: a partner has no ownership or authorship
// concept (unlike companies/jobs), so every member gets the same answer.
// `PartnerContact` is the organisation's own published contact block, the
// same details it prints on its own site. Applying to become a partner
// (`PartnerApplicationsController`) and editing one (`AdminPartnersController`)
// are unchanged and stay gated.
@Feature('partners')
@ApiTags('Partners')
@ApiCookieAuth()
@Controller('partners')
@UseGuards(ActiveMemberGuard)
export class PartnersController {
  constructor(private readonly partnersService: PartnersService) {}

  @Get()
  @Header('Cache-Control', MEMBER_ONLY_READ_CACHE)
  @Header('CDN-Cache-Control', MEMBER_ONLY_READ_CACHE)
  @ApiOperation({ summary: 'List approved partners (members only)' })
  @ApiOkResponse({ description: 'A paginated page of approved partners.' })
  @ApiUnauthorizedResponse({ description: 'Authentication is required.' })
  @ApiForbiddenResponse({ description: 'Requires an active member account.' })
  list(@Query() query: ListPartnersQuery) {
    return this.partnersService.list(query);
  }

  @Get(':slug')
  @Header('Cache-Control', MEMBER_ONLY_READ_CACHE)
  @Header('CDN-Cache-Control', MEMBER_ONLY_READ_CACHE)
  @ApiOperation({
    summary: 'Get an approved partner by slug (members only)',
  })
  @ApiOkResponse({ description: 'The partner detail.' })
  @ApiNotFoundResponse({ description: 'No approved partner with that slug.' })
  @ApiUnauthorizedResponse({ description: 'Authentication is required.' })
  @ApiForbiddenResponse({ description: 'Requires an active member account.' })
  getBySlug(@Param('slug') slug: string) {
    return this.partnersService.getBySlug(slug);
  }
}

// Submission only. Any active member may apply to become a partner; listing
// and triaging that queue is admin work and lives on `AdminPartnersController`
// under `/admin/partners/applications` (BE-HSG-29). Keeping the two apart
// means this class has one guard shape rather than two, so a route added here
// later cannot accidentally inherit "member" reach for an admin action.
@Feature('partners')
@ApiTags('Partners')
@ApiCookieAuth()
@Controller('partner-applications')
@UseGuards(ActiveMemberGuard)
export class PartnerApplicationsController {
  constructor(private readonly partnersService: PartnersService) {}

  @Post()
  // ENG-720: the global 120 a minute let one member fill the partnerships
  // queue; see `PARTNER_APPLICATION_THROTTLE_LIMIT` for the number.
  @Throttle({
    default: {
      limit: PARTNER_APPLICATION_THROTTLE_LIMIT,
      ttl: seconds(PARTNER_APPLICATION_THROTTLE_TTL_SECONDS),
    },
  })
  @ApiOperation({ summary: 'Submit a partner application' })
  @ApiCreatedResponse({ description: 'The submitted partner application.' })
  @ApiUnauthorizedResponse({ description: 'Authentication is required.' })
  @ApiForbiddenResponse({ description: 'Requires an active member account.' })
  @ApiConflictResponse({
    description:
      'PARTNER_APPLICATION_ALREADY_PENDING when the member already has a pending application for an organisation of that name, or a unique partner slug could not be allocated.',
  })
  submit(
    @CurrentUser() user: CurrentUserData,
    @Body() dto: CreatePartnerApplicationDto,
  ) {
    return this.partnersService.submitApplication(user.userId, dto);
  }

  /**
   * The caller's own applications and where each one stands (PRD-37).
   *
   * PATH. `GET /partner-applications/mine`, on this controller rather than a
   * new one: this is the applications namespace, the submitter already POSTs
   * here, and the class guard (`ActiveMemberGuard`) is already exactly the
   * gate this route wants — a member's own resource, scoped inside the
   * service by `submittedById` so the session, never the wire, decides whose
   * rows come back. That is the identical shape as
   * `WriterApplicationsController.getMine` and `ReportsController.listMine`,
   * the two closest intakes on the platform. The admin queue stays where it
   * is, on `AdminPartnersController` behind the admin/staff gate; adding this
   * here does not widen that by anything.
   *
   * `mine` is a literal segment and this controller declares no `:id` route,
   * so there is nothing for it to be swallowed by. Declared first anyway, the
   * convention `AdminPartnersController` already follows.
   */
  @Get('mine')
  @ApiOperation({ summary: "The caller's own partner applications" })
  @ApiOkResponse({
    description:
      'The caller’s own applications, newest first, with the decision date where there is one.',
  })
  @ApiUnauthorizedResponse({ description: 'Authentication is required.' })
  @ApiForbiddenResponse({ description: 'Requires an active member account.' })
  listMine(@CurrentUser() user: CurrentUserData) {
    return this.partnersService.listMine(user.userId);
  }
}

// Admin edit of an approved partner's featured/testimonial marketing fields.
// Separate controller for the same reason the applications admin routes are
// split out: a distinct guard shape (admin-only) and path prefix.
@Feature('partners')
@ApiTags('Admin — Partners')
@ApiCookieAuth()
@Controller('admin/partners')
@UseGuards(ActiveMemberGuard, RolesOrStaffGuard)
@Roles(UserRole.Admin)
@StaffRoles('partnerships')
export class AdminPartnersController {
  constructor(private readonly partnersService: PartnersService) {}

  @Get()
  @ApiOperation({ summary: 'List approved partners for admin editing' })
  @ApiOkResponse({ description: 'Every approved partner, newest first.' })
  @ApiUnauthorizedResponse({ description: 'Authentication is required.' })
  @ApiForbiddenResponse({
    description: 'Requires the admin role, or the `partnerships` staff role.',
  })
  list() {
    return this.partnersService.listApproved();
  }

  // The application queue. Declared before `PATCH :id` so Nest matches the
  // literal `applications` segment rather than binding it as an `id`.
  @Get('applications')
  @ApiOperation({ summary: 'List pending partner applications' })
  @ApiOkResponse({ description: 'The pending-triage application queue.' })
  @ApiUnauthorizedResponse({ description: 'Authentication is required.' })
  @ApiForbiddenResponse({
    description: 'Requires the admin role, or the `partnerships` staff role.',
  })
  listApplications(
    @CurrentUser() user: CurrentUserData,
    @Query() query: ListPartnerApplicationsQuery,
  ) {
    return this.partnersService.listApplications({
      // `me` is resolved here, from the session, so the wire never carries a
      // reviewer's id and one reviewer cannot ask what another is holding.
      // Mirrors `AdminVerificationController.listRequests` exactly.
      assignedTo:
        query.assignedTo === 'me'
          ? user.userId
          : (query.assignedTo ?? undefined),
    });
  }

  /**
   * Claim or release a partner application (OPS-04).
   *
   * The same route shape, body and semantics as
   * `PATCH /mod/reports/:id/assignment`: self-assign only, 409 when someone
   * else holds it, release only what you hold. Declared before
   * `PATCH applications/:id` for the literal-before-parameterized convention
   * this controller already follows, and it inherits the class gate unchanged
   * (`@Roles(Admin)` union `@StaffRoles('partnerships')`) — claiming is part
   * of working the queue, so whoever may triage an application may hold one.
   */
  @Patch('applications/:id/assignment')
  @ApiOperation({ summary: 'Claim or release a partner application' })
  @ApiOkResponse({ description: 'The updated partner application.' })
  @ApiUnauthorizedResponse({ description: 'Authentication is required.' })
  @ApiForbiddenResponse({
    description: 'Requires the admin role, or the `partnerships` staff role.',
  })
  @ApiNotFoundResponse({
    description: 'The partner application does not exist.',
  })
  @ApiConflictResponse({
    description:
      'Already claimed by someone else, or it changed while you were acting on it.',
  })
  setApplicationAssignment(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: QueueAssignmentDto,
  ) {
    return this.partnersService.setApplicationAssignment(
      id,
      user.userId,
      user.role,
      dto.assign,
    );
  }

  @Patch('applications/:id')
  @ApiOperation({ summary: 'Approve or reject a partner application' })
  @ApiOkResponse({ description: 'The triaged partner application.' })
  @ApiUnauthorizedResponse({ description: 'Authentication is required.' })
  @ApiForbiddenResponse({
    description:
      'Requires the admin role, or the `partnerships` staff role. PARTNER_SELF_REVIEW when the caller filed the application or maintains the partner page.',
  })
  @ApiNotFoundResponse({
    description: 'The partner application does not exist.',
  })
  triage(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: TriagePartnerApplicationDto,
  ) {
    // The actor rides along for the self-review refusal (SEC-144) and so the
    // decision notification can skip the person who decided (PRD-37).
    return this.partnersService.triage(id, dto.action, dto.note, user.userId);
  }

  @Patch(':id')
  @ApiOperation({ summary: "Update a partner's featured/testimonial fields" })
  @ApiOkResponse({ description: 'The updated partner.' })
  @ApiUnauthorizedResponse({ description: 'Authentication is required.' })
  @ApiForbiddenResponse({
    description: 'Requires the admin role, or the `partnerships` staff role.',
  })
  @ApiNotFoundResponse({ description: 'The partner does not exist.' })
  @ApiConflictResponse({
    description: 'A testimonial quote requires an author.',
  })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdatePartnerAdminDto,
  ) {
    return this.partnersService.updateAdminFields(id, dto);
  }
}
