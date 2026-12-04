import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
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
import {
  CurrentUser,
  CurrentUserData,
} from '../auth/decorators/current-user.decorator';
import { StaffRoles } from '../auth/decorators/staff-roles.decorator';
import { ActiveMemberGuard } from '../auth/guards/active-member.guard';
import { StaffRolesGuard } from '../auth/guards/staff-roles.guard';
import { Feature } from '../common/feature.decorator';
import { CreateIssueDto } from './dto/create-issue.dto';
import { UpdateCoverDto } from './dto/update-cover.dto';
import { UpdateDigestDto } from './dto/update-digest.dto';
import { UpdateIssueClosesOnDto } from './dto/update-issue-closes-on.dto';
import { UpdateIssueScheduleDto } from './dto/update-issue-schedule.dto';
import { UpdateRunOrderDto } from './dto/update-run-order.dto';
import { UpdateSubmissionDeadlineDto } from './dto/update-submission-deadline.dto';
import { MagazineIssueCostsService } from './magazine-issue-costs.service';
import { MagazinePieceService } from './magazine-piece.service';
import { AcceptsStorageKeys } from '../storage/accepts-storage-keys.decorator';

// ActiveMemberGuard runs first (a suspended moderator is locked out), then
// StaffRolesGuard requires the `magazine_editor` staff role (admins are a
// superset). Route prefix is `magazine/admin/issues` — distinct from
// `magazine/admin/pieces`/`magazine/admin/pitches`/`magazine/admin/desk-summary`
// on AdminMagazinePiecesController, `magazine/admin/decks` on
// AdminMagazineDecksController, and the public `magazine/*` GET routes on
// MagazineController. `:number` is the issue's public display number (a
// varchar like "05", NOT a uuid or int) — never ParseUUIDPipe/ParseIntPipe it.
@Feature('magazine')
@ApiTags('Admin — Magazine')
@ApiCookieAuth()
@ApiUnauthorizedResponse({ description: 'Not authenticated.' })
@ApiForbiddenResponse({
  description: 'Magazine editor staff role or admin role required.',
})
@Controller('magazine/admin/issues')
@UseGuards(ActiveMemberGuard, StaffRolesGuard)
@StaffRoles('magazine_editor')
export class AdminMagazineIssuesController {
  constructor(
    private readonly magazinePieces: MagazinePieceService,
    // CON-18 — the issue-cost roll-up lives on its own service beside
    // `MagazinePieceService`, the way `MagazineIssueContentsService` does.
    private readonly issueCosts: MagazineIssueCostsService,
  ) {}

  @Get()
  @ApiOperation({
    summary: 'List every issue for the desk switcher, newest number first.',
  })
  @ApiOkResponse({
    description:
      "Each issue's id, display number, title, theme, publish date, and slot fill. " +
      'Distinct from the public `GET /magazine/issues`, which omits `id` and `theme`.',
  })
  listIssues() {
    return this.magazinePieces.listIssuesForDesk();
  }

  @Post()
  @ApiOperation({ summary: 'Create a magazine issue.' })
  @ApiCreatedResponse({ description: 'The created issue.' })
  @ApiBadRequestResponse({ description: 'The issue payload is invalid.' })
  @ApiConflictResponse({
    description: 'An issue already exists with this display number.',
  })
  createIssue(
    @Body() dto: CreateIssueDto,
    @CurrentUser() user: CurrentUserData,
  ) {
    return this.magazinePieces.createIssue(dto, user.userId);
  }

  // Declared BEFORE `:number` — Nest matches routes in declaration order,
  // and `current` would otherwise be swallowed as a `:number` value.
  @Get('current')
  @ApiOperation({
    summary: "Get the desk header's current-issue summary.",
  })
  @ApiOkResponse({
    description:
      'The newest issue by display number (slot fill vs. total), or null when no issue exists yet.',
  })
  getCurrentIssue() {
    return this.magazinePieces.getCurrentIssueSummary();
  }

  // CON-18 — the money roll-up the desk could not run while every amount was
  // free text. One more path segment than `:number`, so it never competes
  // with the production record for a match.
  @Get(':number/costs')
  @ApiOperation({
    summary: 'What this issue cost: fees, expenses, paid and outstanding.',
  })
  @ApiOkResponse({
    description:
      'Totals per currency across every payment row on the issue, each a ' +
      'decimal string summed in Postgres. `unpricedCount` is how many ' +
      'payment rows carry no amount and so sit outside the totals.',
  })
  @ApiNotFoundResponse({ description: 'No issue exists for this number.' })
  getIssueCosts(@Param('number') number: string) {
    return this.issueCosts.getIssueCosts(number);
  }

  // PRD-106 — the submission deadline, read and written on its own pair of
  // routes. Two path segments, so neither competes with `:number` for a match.
  @Get(':number/submission-deadline')
  @ApiOperation({
    summary: 'When submissions close for this issue.',
  })
  @ApiOkResponse({
    description:
      '`{ submissionDeadline }` as `YYYY-MM-DD`, or `null` when the desk has ' +
      'set none. The public submit-story form prints its deadline line only ' +
      'when a real date is stored here.',
  })
  @ApiNotFoundResponse({ description: 'No issue exists for this number.' })
  getSubmissionDeadline(@Param('number') number: string) {
    return this.magazinePieces.getSubmissionDeadline(number);
  }

  @Patch(':number/submission-deadline')
  @ApiOperation({
    summary:
      'Set, move, or clear when submissions close (`null` clears it, which ' +
      'takes the deadline line off the public submit-story form).',
  })
  @ApiOkResponse({ description: 'The stored submission deadline.' })
  @ApiBadRequestResponse({ description: 'The deadline is invalid.' })
  @ApiNotFoundResponse({ description: 'No issue exists for this number.' })
  updateSubmissionDeadline(
    @Param('number') number: string,
    @Body() dto: UpdateSubmissionDeadlineDto,
    @CurrentUser() user: CurrentUserData,
  ) {
    return this.magazinePieces.updateSubmissionDeadline(
      number,
      dto,
      user.userId,
    );
  }

  // The day the issue stops taking copy, on its own pair of routes beside the
  // submission deadline. Two path segments, so neither competes with
  // `:number` for a match.
  @Get(':number/closes-on')
  @ApiOperation({
    summary: 'When this issue stops taking copy.',
  })
  @ApiOkResponse({
    description:
      '`{ closesOn }` as `YYYY-MM-DD`, or `null` when the desk has set none. ' +
      'The desk header counts down to this date.',
  })
  @ApiNotFoundResponse({ description: 'No issue exists for this number.' })
  getIssueClosesOn(@Param('number') number: string) {
    return this.magazinePieces.getIssueClosesOn(number);
  }

  @Patch(':number/closes-on')
  @ApiOperation({
    summary:
      'Set, move, or clear when this issue stops taking copy (`null` clears ' +
      'it, which takes the countdown off the desk header).',
  })
  @ApiOkResponse({ description: 'The stored close date.' })
  @ApiBadRequestResponse({ description: 'The close date is invalid.' })
  @ApiNotFoundResponse({ description: 'No issue exists for this number.' })
  updateIssueClosesOn(
    @Param('number') number: string,
    @Body() dto: UpdateIssueClosesOnDto,
    @CurrentUser() user: CurrentUserData,
  ) {
    return this.magazinePieces.updateIssueClosesOn(number, dto, user.userId);
  }

  @Get(':number')
  @ApiOperation({ summary: 'Get the issue production record.' })
  @ApiOkResponse({
    description:
      'The issue with its running order, cover, issue-panel curation, and ' +
      'ship checklist.',
  })
  @ApiNotFoundResponse({ description: 'No issue exists for this number.' })
  getIssueProduction(@Param('number') number: string) {
    return this.magazinePieces.getIssueProduction(number);
  }

  @Patch(':number/run-order')
  @ApiOperation({ summary: "Replace the issue's running order." })
  @ApiOkResponse({ description: 'The updated issue production record.' })
  @ApiNotFoundResponse({ description: 'No issue exists for this number.' })
  updateRunOrder(
    @Param('number') number: string,
    @Body() dto: UpdateRunOrderDto,
    @CurrentUser() user: CurrentUserData,
  ) {
    return this.magazinePieces.updateRunOrder(number, dto, user.userId);
  }

  @Patch(':number/digest')
  @ApiOperation({
    summary:
      "Replace the issue's in-app issue-panel and social curation (the " +
      'curated order and per-piece blurbs the public issue page renders).',
  })
  @ApiOkResponse({ description: 'The updated issue production record.' })
  @ApiNotFoundResponse({ description: 'No issue exists for this number.' })
  updateDigest(@Param('number') number: string, @Body() dto: UpdateDigestDto) {
    return this.magazinePieces.updateDigest(number, dto);
  }

  @AcceptsStorageKeys('shared-upload')
  @Patch(':number/cover')
  @ApiOperation({ summary: "Update the issue's cover art and coverlines." })
  @ApiOkResponse({ description: 'The updated issue production record.' })
  @ApiNotFoundResponse({ description: 'No issue exists for this number.' })
  updateCover(
    @Param('number') number: string,
    @Body() dto: UpdateCoverDto,
    @CurrentUser() user: CurrentUserData,
  ) {
    return this.magazinePieces.updateCover(number, dto, user.userId);
  }

  @Patch(':number/schedule')
  @ApiOperation({
    summary:
      "Set, move, or clear the issue's publish date (`null` un-schedules it).",
  })
  @ApiOkResponse({ description: 'The updated issue production record.' })
  @ApiBadRequestResponse({ description: 'The publish date is invalid.' })
  @ApiNotFoundResponse({ description: 'No issue exists for this number.' })
  updateIssueSchedule(
    @Param('number') number: string,
    @Body() dto: UpdateIssueScheduleDto,
    @CurrentUser() user: CurrentUserData,
  ) {
    return this.magazinePieces.updateIssueSchedule(number, dto, user.userId);
  }

  @Post(':number/ship')
  @ApiOperation({
    summary:
      'Ship the issue: publish every linked piece that is ready, past its care gate, and format-complete. ' +
      'Anything else holds and is reported.',
  })
  @ApiOkResponse({
    description:
      'The updated issue production record. `lastShip` reports what this ship did: when it ran, when the ' +
      'pieces go live (09:00 Europe/Lisbon on a future issue date, immediately otherwise), which pieces ' +
      'published, and every held piece with its reasons.',
  })
  @ApiNotFoundResponse({ description: 'No issue exists for this number.' })
  shipIssue(
    @Param('number') number: string,
    @CurrentUser() user: CurrentUserData,
  ) {
    return this.magazinePieces.shipIssue(number, user.userId);
  }
}
