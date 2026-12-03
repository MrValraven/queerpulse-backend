import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { Throttle, seconds } from '@nestjs/throttler';
import {
  CurrentUser,
  CurrentUserData,
} from '../auth/decorators/current-user.decorator';
import { ActiveMemberGuard } from '../auth/guards/active-member.guard';
import { Feature } from '../common/feature.decorator';
import { PaginationQuery } from '../common/pagination.query';
import { ConnectionsService } from '../connections/connections.service';
import { EventsService } from '../events/events.service';
import type { ProfileEventsResponse } from '../events/member-profile-events';
import { VouchService } from '../vouch/vouch.service';
import { CloseBoardItemDto } from './dto/close-board-item.dto';
import { UpdateActivityVisibilityDto } from './dto/update-activity-visibility.dto';
import { ListMembersQuery } from './dto/list-members.query';
import { ReplaceBoardDto } from './dto/replace-board.dto';
import { ReplaceGroupsDto } from './dto/replace-groups.dto';
import { ReplaceShapingsDto } from './dto/replace-shapings.dto';
import { ReplaceSkillsDto } from './dto/replace-skills.dto';
import { ReplaceSocialsDto } from './dto/replace-socials.dto';
import { ReplaceWorkDto } from './dto/replace-work.dto';
import { RespondToBoardItemDto } from './dto/respond-to-board-item.dto';
import { UpdateMemberPhotoFramingDto } from './dto/update-member-photo-framing.dto';
import { UpdateProfileDto } from './dto/update-profile.dto';
import { UpdateUsernameDto } from './dto/update-username.dto';
import { LastActiveService } from './last-active.service';
import { NowInsightsService } from './now-insights.service';
import { MemberPhotoFramingResult, ProfilesService } from './profiles.service';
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
  ApiUnprocessableEntityResponse,
} from '@nestjs/swagger';

@ApiTags('Profiles')
@ApiCookieAuth('access_token')
@Controller('profiles')
export class ProfilesController {
  constructor(
    private readonly profilesService: ProfilesService,
    private readonly connectionsService: ConnectionsService,
    private readonly lastActive: LastActiveService,
    private readonly nowInsights: NowInsightsService,
    private readonly eventsService: EventsService,
  ) {}

  // pending-ok: edit your own draft profile.
  @ApiOperation({ summary: "Update the caller's own profile" })
  @ApiOkResponse({ description: "The caller's full profile after the update." })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid session.' })
  @ApiNotFoundResponse({ description: 'The caller has no profile.' })
  @ApiBadRequestResponse({
    description:
      'A featured-community slug is duplicated, unknown, or one the member cannot feature.',
  })
  @Patch('me')
  updateMe(
    @CurrentUser() user: CurrentUserData,
    @Body() dto: UpdateProfileDto,
  ) {
    return this.profilesService.updateMe(user.userId, dto);
  }

  // pending-ok: frame the photo on your own draft profile, same as PATCH me.
  // Declared before the 'me/...' routes and every ':slug' route so the static
  // path is never captured by a dynamic one. This handler is deliberately
  // absent from `SHARED_UPLOAD_HANDLERS`: the storage-key interceptor keeps
  // its strict rule here, so the body may only name the caller's own avatar
  // key, in either shape: a legacy `avatars/<callerId>/...` key, owned by the
  // id in its middle segment, or an owner-free `member-avatars/<uuid>/...`
  // key (SEC-136), owned by its `member_storage_keys` row. A key owned by
  // another account, or a `member-avatars/` key no row registers, answers
  // 403 `UPLOAD_NOT_YOURS`. The handler name `updatePhotoFraming` is what the
  // interceptor looks up, so it must not be renamed.
  @ApiOperation({
    summary: "Reposition the caller's own photo on tall member cards",
  })
  @ApiOkResponse({
    description: 'The stored, normalized framing: { photoFraming }.',
  })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid session.' })
  @ApiNotFoundResponse({
    description: 'The caller has no profile (code PROFILE_NOT_FOUND).',
  })
  @ApiConflictResponse({
    description:
      'The caller has no photo that renders (code PHOTO_FRAMING_NO_PHOTO), or the photo changed since it was framed (code PHOTO_FRAMING_PHOTO_CHANGED).',
  })
  @ApiBadRequestResponse({
    description:
      'Malformed body: non-finite or non-number values, a missing framing, an empty avatarUrl or extra keys.',
  })
  @ApiForbiddenResponse({
    description:
      'The body names a storage key owned by another account (code UPLOAD_NOT_YOURS).',
  })
  @Throttle({ default: { limit: 30, ttl: seconds(60) } })
  @Patch('me/photo-framing')
  updatePhotoFraming(
    @CurrentUser() user: CurrentUserData,
    @Body() dto: UpdateMemberPhotoFramingDto,
  ): Promise<MemberPhotoFramingResult> {
    return this.profilesService.updatePhotoFraming(user.userId, dto);
  }

  // Set/rename the caller's mandatory global @username (design plan PART C /
  // UC4). Declared with the other 'me/...' routes so 'me' is never captured by
  // ':slug'. 409 when taken, 422 when invalid/reserved.
  @ApiOperation({ summary: "Set or rename the caller's global @username" })
  @ApiOkResponse({
    description: "The caller's full profile after the username change.",
  })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid session.' })
  @ApiNotFoundResponse({ description: 'The caller has no profile.' })
  @ApiConflictResponse({ description: 'That username is already taken.' })
  @ApiUnprocessableEntityResponse({
    description: 'The username is invalid or reserved.',
  })
  @Patch('me/username')
  updateUsername(
    @CurrentUser() user: CurrentUserData,
    @Body() dto: UpdateUsernameDto,
  ) {
    return this.profilesService.updateUsername(user.userId, dto.username);
  }

  // The caller's own coarse "recently active" band plus their opt-out, so the
  // privacy switch can show what it is actually hiding. Declared with the other
  // 'me/...' routes so 'me' is never captured by ':slug'.
  @ApiOperation({
    summary: "The caller's own activity band and its opt-out",
  })
  @ApiOkResponse({
    description:
      'The band the caller currently reads as (null when nothing is recorded yet) and whether it is hidden from other members.',
  })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid session.' })
  @Get('me/activity-visibility')
  async getActivityVisibility(@CurrentUser() user: CurrentUserData) {
    const signal = await this.lastActive.getSignal(user.userId);
    return { band: signal.band, isHidden: signal.isHidden };
  }

  @ApiOperation({
    summary: "Hide or show the caller's activity band to other members",
  })
  @ApiOkResponse({
    description: "The stored preference and the caller's own band after it.",
  })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid session.' })
  @Patch('me/activity-visibility')
  async updateActivityVisibility(
    @CurrentUser() user: CurrentUserData,
    @Body() dto: UpdateActivityVisibilityDto,
  ) {
    const signal = await this.lastActive.setHidden(user.userId, dto.isHidden);
    return { band: signal.band, isHidden: signal.isHidden };
  }

  // Declared with the other 'me/...' routes so 'me' is never captured by
  // ':slug'.
  @ApiOperation({
    summary: "The caller's own Now card figures",
    description:
      'Hellos and replies over the trailing 90 days, per-chip counts keyed by the raw request reason, when the status last changed, and the five newest retired statuses. Owner-only by construction: it reads the caller and takes no slug.',
  })
  @ApiOkResponse({ description: "The caller's Now insights." })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid session.' })
  @Get('me/now-insights')
  getNowInsights(@CurrentUser() user: CurrentUserData) {
    return this.nowInsights.getForOwner(user.userId);
  }

  @ApiOperation({ summary: "Replace the caller's social links" })
  @ApiOkResponse({ description: 'The persisted social links, in order.' })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid session.' })
  @Put('me/socials')
  replaceSocials(
    @CurrentUser() user: CurrentUserData,
    @Body() dto: ReplaceSocialsDto,
  ) {
    return this.profilesService.replaceSocials(user.userId, dto.items);
  }

  @ApiOperation({ summary: "Replace the caller's work/portfolio items" })
  @ApiOkResponse({ description: 'The persisted work items, in order.' })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid session.' })
  @Put('me/work')
  replaceWork(
    @CurrentUser() user: CurrentUserData,
    @Body() dto: ReplaceWorkDto,
  ) {
    return this.profilesService.replaceWork(user.userId, dto.items);
  }

  @ApiOperation({ summary: "Replace the caller's skills" })
  @ApiOkResponse({ description: 'The persisted skills, in order.' })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid session.' })
  @Put('me/skills')
  replaceSkills(
    @CurrentUser() user: CurrentUserData,
    @Body() dto: ReplaceSkillsDto,
  ) {
    return this.profilesService.replaceSkills(user.userId, dto.items);
  }

  @ApiOperation({ summary: "Replace the caller's board posts" })
  @ApiOkResponse({ description: 'The persisted board posts, in order.' })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid session.' })
  @ApiBadRequestResponse({
    description: 'A board slug is duplicated in the payload.',
  })
  @Put('me/board')
  replaceBoard(
    @CurrentUser() user: CurrentUserData,
    @Body() dto: ReplaceBoardDto,
  ) {
    return this.profilesService.replaceBoard(user.userId, dto.items);
  }

  @ApiOperation({
    summary: "Mark one of the caller's board items closed/found",
  })
  @ApiOkResponse({ description: 'The board item, now closed.' })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid session.' })
  @ApiNotFoundResponse({ description: 'No board item with that slug.' })
  @Patch('me/board/:slug/close')
  closeBoardItem(
    @CurrentUser() user: CurrentUserData,
    @Param('slug') slug: string,
    @Body() dto: CloseBoardItemDto,
  ) {
    return this.profilesService.closeBoardItem(user.userId, slug, dto.note);
  }

  @ApiOperation({
    summary: "Renew one of the caller's board items, or repost an expired one",
  })
  @ApiOkResponse({ description: 'The board item, with a fresh expiry.' })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid session.' })
  @ApiNotFoundResponse({ description: 'No board item with that slug.' })
  @ApiConflictResponse({
    description: 'The post is closed, or has hit its renewal limit.',
  })
  @Patch('me/board/:slug/renew')
  renewBoardItem(
    @CurrentUser() user: CurrentUserData,
    @Param('slug') slug: string,
  ) {
    return this.profilesService.renewBoardItem(user.userId, slug);
  }

  @ApiOperation({ summary: "Replace the caller's shaping entries" })
  @ApiOkResponse({
    description: 'The persisted shaping entries, in canonical order.',
  })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid session.' })
  @ApiBadRequestResponse({
    description: 'A shaping kind is duplicated in the payload.',
  })
  @Put('me/shapings')
  replaceShapings(
    @CurrentUser() user: CurrentUserData,
    @Body() dto: ReplaceShapingsDto,
  ) {
    return this.profilesService.replaceShapings(user.userId, dto.items);
  }

  @ApiOperation({ summary: "Replace the caller's group memberships" })
  @ApiOkResponse({ description: 'The persisted group memberships.' })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid session.' })
  @ApiBadRequestResponse({
    description: 'A group slug is unknown or duplicated.',
  })
  @Put('me/groups')
  replaceGroups(
    @CurrentUser() user: CurrentUserData,
    @Body() dto: ReplaceGroupsDto,
  ) {
    return this.profilesService.replaceGroups(user.userId, dto.items);
  }

  // Owner-only by construction: it reads `user.userId` and takes no slug, so
  // there is no other member's board it could return. Declared with the other
  // 'me/...' routes so 'me' is never captured by ':slug'.
  @ApiOperation({ summary: "The caller's own board insights" })
  @ApiOkResponse({
    description: 'Funnel counts over the window, and matches per post.',
  })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid session.' })
  @Get('me/board-insights')
  getBoardInsights(@CurrentUser() user: CurrentUserData) {
    return this.profilesService.getBoardInsights(user.userId);
  }

  // Active members only (browsing someone else's profile). Declared AFTER the
  // 'me/...' routes so 'me' is never captured by ':slug'.
  @ApiOperation({ summary: 'Get another member’s profile by slug' })
  @ApiOkResponse({
    description:
      'The full profile, or the limited card when visibility restricts the viewer.',
  })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid session.' })
  @ApiForbiddenResponse({ description: 'Caller is not an active member.' })
  @ApiNotFoundResponse({
    description:
      'No profile with that slug. When the slug is a username its owner renamed away from and the reclaim cooldown is still running, the body carries code PROFILE_MOVED and the current slug to redirect to.',
  })
  @Get(':slug')
  @UseGuards(ActiveMemberGuard)
  getBySlug(@CurrentUser() user: CurrentUserData, @Param('slug') slug: string) {
    // `user.role` lets a moderator/admin still view a taken-down member's
    // profile (the takedown 404s it for ordinary members only).
    return this.profilesService.getBySlug(slug, user.userId, user.role);
  }

  // Declared AFTER ':slug' but is not shadowed by it — ':slug/mutuals' is a
  // distinct two-segment path Express/Nest only matches on its own route.
  @ApiOperation({
    summary: 'Mutual accepted connections between the caller and a member',
  })
  @ApiOkResponse({
    description:
      'The shared accepted-connection count and up to 2 of their names. A mutual the caller cannot see in the member directory, or who keeps their own trust network private, is left out of both. A zero count and no names when the viewer only gets the limited profile card; the count with no names when the member keeps their trust network private.',
  })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid session.' })
  @ApiForbiddenResponse({ description: 'Caller is not an active member.' })
  @ApiNotFoundResponse({
    description:
      'No profile with that slug. When the slug is a username its owner renamed away from and the reclaim cooldown is still running, the body carries code PROFILE_MOVED and the current slug to redirect to.',
  })
  @Get(':slug/mutuals')
  @UseGuards(ActiveMemberGuard)
  async getMutuals(
    @CurrentUser() user: CurrentUserData,
    @Param('slug') slug: string,
  ) {
    const target = await this.profilesService.findBySlugOrThrow(
      slug,
      user.userId,
      user.role,
    );
    if (target.userId === user.userId) {
      // Viewing your own profile: "mutual connections with yourself" is a
      // meaningless (and pointlessly expensive) query — short-circuit.
      return { count: 0, members: [] };
    }
    // SEC-138: who the member is connected to belongs to the full profile.
    // A viewer held to the limited card gets the same empty answer the
    // events section gives, before any connection query runs.
    if (!(await this.profilesService.canViewFull(target, user.userId))) {
      return { count: 0, members: [] };
    }
    // SEC-161: each mutual passes the member-set boundary `/members` holds
    // for this viewer (account status, blocks, hidden from viewer, "Hide me
    // for 24 hours", takedown) and their own `privateNetwork`, before the
    // count is taken. Bound here because `ProfilesService` depends on
    // `ConnectionsService`, as on the vouchers roster below.
    const visibleMemberIds = (userIds: string[]) =>
      this.profilesService.visibleMemberIds(user.userId, userIds);
    // "Keep my trust network private" (`privateNetwork`, SEC-17) withholds
    // the names the way the voucher roster does: the shielded count stays,
    // and a zero name limit means no mutual's name is ever read.
    if (target.privateNetwork) {
      return this.connectionsService.mutualMembers(
        user.userId,
        target.userId,
        visibleMemberIds,
        0,
      );
    }
    return this.connectionsService.mutualMembers(
      user.userId,
      target.userId,
      visibleMemberIds,
    );
  }

  // Declared AFTER ':slug'; Express matches this two-segment path on its own,
  // as with ':slug/mutuals' above.
  @ApiOperation({
    summary: 'Events a member hosts or co-hosts',
  })
  @ApiOkResponse({
    description:
      'Up to 12 upcoming or underway events (soonest first) and up to 6 past ones (latest first), each card carrying the member’s role (host or cohost). Both lists are empty when the viewer only gets the limited profile card.',
  })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid session.' })
  @ApiForbiddenResponse({ description: 'Caller is not an active member.' })
  @ApiNotFoundResponse({
    description:
      'No profile with that slug. When the slug is a username its owner renamed away from and the reclaim cooldown is still running, the body carries code PROFILE_MOVED and the current slug to redirect to.',
  })
  @Get(':slug/events')
  @Feature('events')
  @UseGuards(ActiveMemberGuard)
  async getEvents(
    @CurrentUser() user: CurrentUserData,
    @Param('slug') slug: string,
  ): Promise<ProfileEventsResponse> {
    const target = await this.profilesService.findBySlugOrThrow(
      slug,
      user.userId,
      user.role,
    );
    // A viewer held to the limited card learns nothing more here: the
    // section answers empty before any event query runs.
    if (!(await this.profilesService.canViewFull(target, user.userId))) {
      return { upcoming: [], past: [] };
    }
    return this.eventsService.listForMemberProfile(target.userId, user.userId);
  }

  // Declared AFTER ':slug' but is not shadowed by it — ':slug/board/:postSlug/
  // responses' is a distinct three-segment path Express/Nest only matches on
  // its own route, same as ':slug/mutuals' above.
  @ApiOperation({ summary: "Respond to a member's board post" })
  @ApiOkResponse({ description: 'The recorded response.' })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid session.' })
  @ApiForbiddenResponse({
    description: 'Your own post, or a board that is not open to you.',
  })
  @ApiNotFoundResponse({ description: 'No open board item with that slug.' })
  @ApiConflictResponse({ description: 'You have already responded.' })
  @Post(':slug/board/:postSlug/responses')
  respondToBoardItem(
    @CurrentUser() user: CurrentUserData,
    @Param('slug') slug: string,
    @Param('postSlug') postSlug: string,
    @Body() dto: RespondToBoardItemDto,
  ) {
    return this.profilesService.respondToBoardItem(
      user.userId,
      slug,
      postSlug,
      dto.kind,
      dto.note,
    );
  }
}

@ApiTags('Profiles')
@ApiCookieAuth('access_token')
@Controller('members')
export class MembersController {
  constructor(
    private readonly profilesService: ProfilesService,
    private readonly vouchService: VouchService,
  ) {}

  @ApiOperation({ summary: 'Search and page the member directory' })
  @ApiOkResponse({
    description:
      'A page of member cards with `total`, `page`, `pageSize`, and `facets` — ' +
      'per-option availability counts for the sidebar filter groups, each ' +
      "counted with its own group's filter left out.",
  })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid session.' })
  @ApiForbiddenResponse({ description: 'Caller is not an active member.' })
  @Get()
  @UseGuards(ActiveMemberGuard)
  list(@CurrentUser() user: CurrentUserData, @Query() query: ListMembersQuery) {
    return this.profilesService.searchMembers(query, user.userId);
  }

  // ENG-436: moved here from `VouchController`. The roster resolves its
  // target through `findBySlugOrThrow`, the same gate as the profile and
  // `GET profiles/:slug/mutuals`, so a member who blocked the viewer, hid from
  // them, is inside "Hide me for 24 hours", was taken down, or has
  // deactivated or been suspended 404s here too. `ProfilesModule` already
  // imports `VouchModule`; the reverse import would be a module cycle.
  @ApiTags('Vouches')
  @ApiOperation({
    summary: 'List members who vouched for a member (paginated)',
  })
  @ApiOkResponse({
    description:
      'A page of vouchers. The true count with an empty roster when the viewer only gets the limited profile card, or when the member hid their roster.',
  })
  @ApiNotFoundResponse({
    description:
      'No member with that slug, or one the caller may not see. A renamed slug inside its reclaim cooldown carries code PROFILE_MOVED and the current slug.',
  })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  @Get(':slug/vouchers')
  @UseGuards(ActiveMemberGuard)
  async vouchers(
    @CurrentUser() user: CurrentUserData,
    @Param('slug') slug: string,
    @Query() page: PaginationQuery,
  ) {
    const target = await this.profilesService.findBySlugOrThrow(
      slug,
      user.userId,
      user.role,
    );
    // SEC-138: the named roster (names, faces, notes) belongs to the full
    // profile. A viewer held to the limited card gets the vouch count the
    // limited card already carries and an empty roster, the same answer a
    // hidden roster gives, before any voucher row is read.
    if (!(await this.profilesService.canViewFull(target, user.userId))) {
      return {
        count: await this.vouchService.getVouchCount(target.userId),
        vouchers: [],
      };
    }
    // Each named voucher holds the same member-set boundary as `/members`
    // for this viewer (status, block, hidden-from, 24h hide, takedown).
    return this.vouchService.listVouchers(
      target,
      user.userId,
      (userIds) => this.profilesService.visibleMemberIds(user.userId, userIds),
      page,
    );
  }
}
