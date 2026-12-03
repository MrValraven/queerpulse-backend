import {
  Body,
  Controller,
  Delete,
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
import { Throttle, seconds } from '@nestjs/throttler';
import {
  ApiBadRequestResponse,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiNoContentResponse,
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
import { ActiveMemberGuard } from '../auth/guards/active-member.guard';
import { NotRestrictedGuard } from '../auth/guards/not-restricted.guard';
import { Feature } from '../common/feature.decorator';
import { CreateGroupJoinRequestDto } from './dto/create-group-join-request.dto';
import { CreateGroupListingDto } from './dto/create-group-listing.dto';
import { CreateGroupListingEnquiryDto } from './dto/create-group-listing-enquiry.dto';
import { UpdateGroupListingDto } from './dto/update-group-listing.dto';
import { HousingGroupsService } from './housing-groups.service';

/**
 * Both cache headers of every group read: nothing stores a member response.
 * `private` bars a shared cache and `no-store` bars holding it anywhere, so no
 * CDN can hand one member's answer to the next caller. The listings read on an
 * ACCESS-GATED group also answers 200 to one member and 403 to another
 * (ENG-172), which this header keeps out of every cache as well.
 */
const MEMBER_ONLY_READ_CACHE = 'private, no-store';

/**
 * Directory of vetted housing groups, for active members only since
 * 2026-12-02. The class carries no guard because `join-requests/mine` is
 * deliberately open to any signed-in caller (see its comment); every group
 * read carries `ActiveMemberGuard` itself, and none is `@Public()`. A
 * signed-out caller gets the global `JwtAuthGuard`'s 401; a signed-in account
 * that is not active gets the coded 403 `ACTIVE_MEMBERSHIP_REQUIRED`.
 *
 * Static segments (`listings`, `join-requests`) sit under the `:slug` prefix,
 * so route matching resolves them literally.
 *
 * Join requests come from signed-in active members (ENG-472). The group's
 * screening still collects a `name` and a community-relationship answer, and
 * the member's account is what lets one request per member be enforced, the
 * roster be counted in people, and the decision reach the applicant's bell.
 */
@Feature('housing')
@ApiTags('Housing groups')
@Controller('housing-groups')
export class HousingGroupsController {
  constructor(private readonly groups: HousingGroupsService) {}

  @UseGuards(ActiveMemberGuard)
  @Get()
  @Header('Cache-Control', MEMBER_ONLY_READ_CACHE)
  @Header('CDN-Cache-Control', MEMBER_ONLY_READ_CACHE)
  @ApiOperation({
    summary: 'List published vetted housing groups (members only)',
  })
  @ApiOkResponse({ description: 'All published groups.' })
  @ApiUnauthorizedResponse({ description: 'Not signed in.' })
  @ApiForbiddenResponse({ description: 'Not an active member.' })
  listGroups() {
    return this.groups.listPublished();
  }

  // PRD-242. The applicant's own half of the moderator triage queue: what
  // happened to the applications THIS caller filed, across every group. The
  // bell's `housing_join_decided` row deep-links to
  // `/local/housing/groups/:slug`, and this is what that page reads to say
  // where the application stands.
  //
  // Declared BEFORE the `:slug` family so the literal two-segment path is never
  // read as a slug, and flat rather than `:slug/join-requests/mine` so it
  // matches the co-op read (`GET /housing/coops/join-requests/mine`), whose own
  // page is a grid of every co-op and cannot afford one request per card.
  //
  // Signed-in callers only (no `@Public()`, so the global `JwtAuthGuard`
  // applies) and no further guard: reading the outcome of your own application
  // is not a member-privileged action, and gating it on active membership would
  // hand the bell row a destination that answers its own recipient with a 403.
  // Ownership is the `user_id` match in the service, which an anonymous
  // by-name request can never satisfy.
  //
  // Member-private, so no cache header.
  @Get('join-requests/mine')
  @ApiOperation({ summary: 'Your own group join requests, with their state' })
  @ApiOkResponse({
    description: "The caller's own group join requests, newest first.",
  })
  listMyJoinRequests(@CurrentUser() user: CurrentUserData) {
    return this.groups.listMyJoinRequests(user.userId);
  }

  @UseGuards(ActiveMemberGuard)
  @Get(':slug')
  @Header('Cache-Control', MEMBER_ONLY_READ_CACHE)
  @Header('CDN-Cache-Control', MEMBER_ONLY_READ_CACHE)
  @ApiOperation({ summary: 'Get one published group by slug (members only)' })
  @ApiOkResponse({ description: 'The group.' })
  @ApiNotFoundResponse({ description: 'No published group with that slug.' })
  @ApiUnauthorizedResponse({ description: 'Not signed in.' })
  @ApiForbiddenResponse({ description: 'Not an active member.' })
  getGroup(@Param('slug') slug: string) {
    return this.groups.getPublishedBySlug(slug);
  }

  // ENG-172. What a group holds is for the people it has let in. An OPEN group
  // (`isAccessGated: false`) shows its rooms to every active member. An
  // ACCESS-GATED group answers this read only to a member of that group, which
  // is the flag's documented meaning applied to the read side: ENG-171 stopped
  // a stranger POSTING into a screened group while leaving its rooms, their
  // rents and their count readable by anyone with the slug. A stranger still
  // sees the group, its blurb and its norms, which is what the join flow needs.
  //
  // The `@Header` pair also covers the gated 403 and the 404 for an unknown
  // slug, so no answer from this route is held by a shared cache.
  @UseGuards(ActiveMemberGuard)
  @Get(':slug/listings')
  @Header('Cache-Control', MEMBER_ONLY_READ_CACHE)
  @Header('CDN-Cache-Control', MEMBER_ONLY_READ_CACHE)
  @ApiOperation({
    summary:
      "A group's listings (approved, non-hidden; group members only if gated)",
  })
  @ApiOkResponse({ description: 'The listings.' })
  @ApiUnauthorizedResponse({ description: 'Not signed in.' })
  @ApiForbiddenResponse({
    description:
      'Not an active member, or the group is access-gated and the caller holds no approved join request.',
  })
  @ApiNotFoundResponse({ description: 'No published group with that slug.' })
  async listListings(
    @Param('slug') slug: string,
    @CurrentUser() user: CurrentUserData,
  ) {
    const read = await this.groups.listVisibleListings(slug, user.userId);
    return read.listings;
  }

  // The poster's OWN rooms in this group, in whatever state each is in
  // (LOC-19). The group read above shows only what a moderator has cleared,
  // so a member who submitted a room watched it disappear with no surface
  // anywhere that could say it was waiting, had gone up, had a question
  // against it, or had been refused. Member-private, so no cache header: this
  // is one person's moderation state and must never reach a shared cache.
  @UseGuards(ActiveMemberGuard)
  @Get(':slug/listings/mine')
  @ApiOperation({
    summary: 'Your own rooms in this group, with their review state',
  })
  @ApiOkResponse({ description: "The caller's own listings, newest first." })
  @ApiNotFoundResponse({ description: 'No published group with that slug.' })
  listMyListings(
    @Param('slug') slug: string,
    @CurrentUser() user: CurrentUserData,
  ) {
    return this.groups.listMyListings(slug, user.userId);
  }

  // ENG-472: member-only. An anonymous request could be filed any number of
  // times, by anyone, under any name, and each one counted towards the group
  // once approved. Still tightly throttled so the review queue can't be
  // flooded; the service answers a second live request with a typed 409.
  @UseGuards(ActiveMemberGuard, NotRestrictedGuard)
  @Throttle({ default: { limit: 5, ttl: seconds(60) } })
  @Post(':slug/join-requests')
  @ApiOperation({ summary: 'Ask to join a group (member only)' })
  @ApiCreatedResponse({ description: 'The created join request.' })
  @ApiNotFoundResponse({ description: 'No published group with that slug.' })
  @ApiConflictResponse({
    description:
      'The caller already has a pending or approved request for this group (`code: GROUP_JOIN_ALREADY_REQUESTED`).',
  })
  submitJoinRequest(
    @Param('slug') slug: string,
    @Body() dto: CreateGroupJoinRequestDto,
    @CurrentUser() user: CurrentUserData,
  ) {
    return this.groups.createJoinRequest(slug, dto, user.userId);
  }

  // Sharing a listing into a group requires an active member. Norms (price +
  // accessibility transparency) are enforced by `CreateGroupListingDto`, and
  // the service adds the three gates the sibling member-listing surface has
  // always had (BE-HSG-01): the affirming pledge, a phone-verification step-up
  // and the deterministic risk pass. The result lands in `review` — a 201 here
  // means "submitted", never "published".
  @UseGuards(ActiveMemberGuard, NotRestrictedGuard)
  @Throttle({ default: { limit: 10, ttl: seconds(60) } })
  @Post(':slug/listings')
  @ApiOperation({
    summary: 'Submit a listing to a group for review (member only)',
  })
  @ApiCreatedResponse({
    description: 'The submitted listing, awaiting moderator review.',
  })
  @ApiNotFoundResponse({ description: 'No published group with that slug.' })
  createListing(
    @Param('slug') slug: string,
    @Body() dto: CreateGroupListingDto,
    @CurrentUser() user: CurrentUserData,
  ) {
    return this.groups.createListing(slug, dto, user.userId);
  }

  // BE-HSG-20: the poster corrects their own listing. Until this existed the
  // create was the ONLY member write on a group listing, so a wrong price could
  // not be fixed. An edit that changes what the group page shows re-opens the
  // review, so a listing cannot be approved clean and then rewritten in place.
  @UseGuards(ActiveMemberGuard, NotRestrictedGuard)
  @Patch(':slug/listings/:id')
  @ApiOperation({ summary: 'Correct your own group listing (poster only)' })
  @ApiOkResponse({ description: 'The updated listing.' })
  @ApiNotFoundResponse({ description: 'No such group or listing.' })
  @ApiForbiddenResponse({ description: 'Only the poster can edit a listing.' })
  @ApiConflictResponse({
    description:
      'The room was taken down after a report (code GROUP_LISTING_REPORT_TAKEDOWN); an edit would lift nothing.',
  })
  updateListing(
    @Param('slug') slug: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateGroupListingDto,
    @CurrentUser() user: CurrentUserData,
  ) {
    return this.groups.updateListing(slug, id, dto, user.userId);
  }

  // BE-HSG-20: the poster withdraws their own listing once the room is let.
  // Distinct from the moderator's `hidden` takedown, which records a norm
  // violation and a reason.
  @UseGuards(ActiveMemberGuard)
  @Delete(':slug/listings/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Withdraw your own group listing (poster only)' })
  @ApiNoContentResponse({ description: 'Listing withdrawn.' })
  @ApiNotFoundResponse({ description: 'No such group or listing.' })
  @ApiForbiddenResponse({
    description: 'Only the poster can withdraw a listing.',
  })
  removeListing(
    @Param('slug') slug: string,
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: CurrentUserData,
  ) {
    return this.groups.removeListing(slug, id, user.userId);
  }

  // PRD-443: a reader messages the member who posted a room. The same guards
  // and default throttle as the member-listing enquiry
  // (`POST /housing-listings/:ref/enquiries`), and the same answer shape, so
  // the frontend enquiry modal reads both the same way. A 404 means the room
  // is no longer on the group page.
  @UseGuards(ActiveMemberGuard, NotRestrictedGuard)
  @Post(':slug/listings/:id/enquiries')
  @ApiOperation({ summary: 'Message the member who posted a group room' })
  @ApiCreatedResponse({
    description: 'The conversation id for the delivered enquiry.',
  })
  @ApiNotFoundResponse({
    description: 'No such group, or the room is not on the group page.',
  })
  @ApiBadRequestResponse({
    description:
      'The room is your own, has no poster left to contact, or was posted through the old anonymous form.',
  })
  @ApiForbiddenResponse({
    description:
      'The group is access-gated and the caller is not a member, or a pledge or verification step is outstanding.',
  })
  enquireAboutListing(
    @Param('slug') slug: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreateGroupListingEnquiryDto,
    @CurrentUser() user: CurrentUserData,
  ) {
    return this.groups.createListingEnquiry(slug, id, user.userId, dto);
  }
}
