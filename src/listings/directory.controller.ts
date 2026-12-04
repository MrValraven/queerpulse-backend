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
  Query,
  UseGuards,
} from '@nestjs/common';
import { Throttle, seconds } from '@nestjs/throttler';
import {
  CurrentUser,
  CurrentUserData,
} from '../auth/decorators/current-user.decorator';
import { ActiveMemberGuard } from '../auth/guards/active-member.guard';
import { NotRestrictedGuard } from '../auth/guards/not-restricted.guard';
import { Feature } from '../common/feature.decorator';
import { DirectoryService } from './directory.service';
import { CreateEditSuggestionDto } from './dto/create-edit-suggestion.dto';
import { CreateListingReviewDto } from './dto/create-review.dto';
import {
  ListAdultDirectoryQuery,
  ListListingDirectoryQuery,
} from './dto/list-directory.query';
import { UpdateReviewDto } from './dto/update-review.dto';
import { ListingEditSuggestionsService } from './listing-edit-suggestions.service';
import {
  ApiBadRequestResponse,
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
 * Both cache headers of every read here: nothing stores a member response.
 * `private` bars a shared cache and `no-store` bars holding it anywhere, so no
 * CDN can hand one member's answer to the next caller.
 */
const MEMBER_ONLY_READ_CACHE = 'private, no-store';

/**
 * The directory over the businesses (`listings`) table, backing the local
 * directory, the safe-spaces pages and the host page. Members only
 * since 2026-12-02: the class-level `ActiveMemberGuard` covers every route, and
 * no handler carries `@Public()`. A signed-out caller gets the global
 * `JwtAuthGuard`'s 401; a signed-in account that is not active gets the coded
 * 403 `ACTIVE_MEMBERSHIP_REQUIRED`.
 *
 * Kept a separate controller from `ListingsController`, whose routes address a
 * listing by its owner-scoped `ref`. Every route here is slug-keyed and reached
 * from the directory pages, which only ever hold the slug.
 *
 * `spaces`, `partners`, `attributes`, `safe-spaces`, `by-member` and `adult`
 * are static segments declared before the `:slug` detail route so route
 * matching resolves them literally.
 *
 * Every read sends `MEMBER_ONLY_READ_CACHE` as both `Cache-Control` and
 * `CDN-Cache-Control`. The listing detail (`GET /directory/:slug`) also passes
 * the viewer through, so its `team` block drops people the viewer has blocked
 * or who hid their profile from them; that answer is per-viewer, which is one
 * more reason nothing here may be shared-cached.
 */
@Feature('listings')
@ApiTags('Local Directory')
@ApiCookieAuth()
@Controller('directory')
@UseGuards(ActiveMemberGuard)
export class DirectoryController {
  constructor(
    private readonly directoryService: DirectoryService,
    private readonly editSuggestionsService: ListingEditSuggestionsService,
  ) {}

  // Host page "Partner spaces": live listings flagged as partner venues.
  @Get('spaces')
  @Header('Cache-Control', MEMBER_ONLY_READ_CACHE)
  @Header('CDN-Cache-Control', MEMBER_ONLY_READ_CACHE)
  @ApiOperation({
    summary: 'List live listings flagged as partner venues (members only)',
  })
  @ApiOkResponse({ description: 'The partner spaces.' })
  @ApiUnauthorizedResponse({ description: 'Not signed in.' })
  @ApiForbiddenResponse({ description: 'Not an active member.' })
  listPartnerSpaces() {
    return this.directoryService.listPartnerSpaces();
  }

  // The directory's partner row: listings an admin picked, in their order,
  // as grid cards with the admin's note.
  @Get('partners')
  @Header('Cache-Control', MEMBER_ONLY_READ_CACHE)
  @Header('CDN-Cache-Control', MEMBER_ONLY_READ_CACHE)
  @ApiOperation({
    summary: 'List the directory partners in admin order (members only)',
  })
  @ApiOkResponse({
    description: 'Grid cards with `partnerNote`, ordered by position.',
  })
  @ApiUnauthorizedResponse({ description: 'Not signed in.' })
  @ApiForbiddenResponse({ description: 'Not an active member.' })
  listDirectoryPartners() {
    return this.directoryService.listDirectoryPartners();
  }

  // The listing attribute vocabulary, grouped and scoped, for the "list your
  // business" wizard, the listing editor and the directory filters. A static
  // segment, so it sits above the `:slug` detail route. Replaced
  // `GET /directory/tags` on 2026-10-08.
  @Get('attributes')
  @Header('Cache-Control', MEMBER_ONLY_READ_CACHE)
  @Header('CDN-Cache-Control', MEMBER_ONLY_READ_CACHE)
  @ApiOperation({
    summary:
      'List the listing attribute vocabulary, grouped and scoped (members only)',
  })
  @ApiUnauthorizedResponse({ description: 'Not signed in.' })
  @ApiForbiddenResponse({ description: 'Not an active member.' })
  @ApiOkResponse({
    description:
      'Every attribute group with the kinds of listing and the categories it is offered to, in display order; the premises-only and sensitive slugs; the inclusion practices with their scopes; and the language codes. Create and update accept an attribute only when it is offered to the listing or already on it.',
  })
  listAttributeVocabulary() {
    return this.directoryService.listAttributeVocabulary();
  }

  // Directory grid: every live listing, optionally filtered. Bare array by
  // default; sending `page` opts into the paginated envelope (see
  // `ListListingDirectoryQuery.page`'s doc comment).
  @Get()
  @Header('Cache-Control', MEMBER_ONLY_READ_CACHE)
  @Header('CDN-Cache-Control', MEMBER_ONLY_READ_CACHE)
  @ApiOperation({
    summary: 'List the directory of live listings (members only)',
  })
  @ApiUnauthorizedResponse({ description: 'Not signed in.' })
  @ApiForbiddenResponse({ description: 'Not an active member.' })
  @ApiOkResponse({
    description:
      'Matching directory cards: a bare array by default, or a `{items,total,page,pageSize}` page when `page` is given. Page 1 also carries `facets`: how many listings each filter option would show under the rest of the request (`DirectoryFacetCounts`).',
  })
  listDirectory(@Query() query: ListListingDirectoryQuery) {
    return query.page
      ? this.directoryService.listDirectoryPage(query)
      : this.directoryService.listDirectory(query);
  }

  // Safe Spaces page: verified and removed safe spaces with hero stats.
  @Get('safe-spaces')
  @Header('Cache-Control', MEMBER_ONLY_READ_CACHE)
  @Header('CDN-Cache-Control', MEMBER_ONLY_READ_CACHE)
  @ApiOperation({
    summary:
      'List verified and removed safe spaces with hero stats (members only)',
  })
  @ApiOkResponse({ description: 'The safe-spaces list and stats.' })
  @ApiUnauthorizedResponse({ description: 'Not signed in.' })
  @ApiForbiddenResponse({ description: 'Not an active member.' })
  listSafeSpaces() {
    return this.directoryService.listSafeSpaces();
  }

  // Safe Space detail (verified or removed).
  @Get('safe-spaces/:slug')
  @Header('Cache-Control', MEMBER_ONLY_READ_CACHE)
  @Header('CDN-Cache-Control', MEMBER_ONLY_READ_CACHE)
  @ApiOperation({
    summary: 'Get a safe space (verified or removed) by slug (members only)',
  })
  @ApiOkResponse({
    description:
      'The safe-space detail, with `isAdultsOnly` so an 18+ space opens like any listing and stays out of search engines.',
  })
  @ApiNotFoundResponse({
    description:
      'No safe space with that slug. A paused or taken-down space answers the same 404.',
  })
  @ApiUnauthorizedResponse({ description: 'Not signed in.' })
  @ApiForbiddenResponse({ description: 'Not an active member.' })
  getSafeSpace(@Param('slug') slug: string) {
    return this.directoryService.getSafeSpaceBySlug(slug);
  }

  // Every live listing owned by one member, addressed by the member's profile
  // slug. Declared BEFORE the `:slug` detail route below so the static
  // `by-member` prefix resolves literally. Returns the redacted
  // `DirectoryCardDTO[]` (owner and contact details stay out); an
  // unknown or inactive member yields an empty array.
  @Get('by-member/:slug')
  @Header('Cache-Control', MEMBER_ONLY_READ_CACHE)
  @Header('CDN-Cache-Control', MEMBER_ONLY_READ_CACHE)
  @ApiOperation({
    summary:
      "List live listings owned by a member's profile slug (members only)",
  })
  @ApiOkResponse({
    description:
      'Redacted directory cards (empty for an unknown/inactive member).',
  })
  @ApiUnauthorizedResponse({ description: 'Not signed in.' })
  @ApiForbiddenResponse({ description: 'Not an active member.' })
  listByMember(@Param('slug') slug: string) {
    return this.directoryService.listByMemberSlug(slug);
  }

  // The 18+ listings, for the Online tab's "Show 18+ shops" chip. Every
  // directory grid leaves these out, so this is the one read that lists them.
  // A static segment, so it sits above the `:slug` detail route.
  @Get('adult')
  @Header('Cache-Control', MEMBER_ONLY_READ_CACHE)
  @Header('CDN-Cache-Control', MEMBER_ONLY_READ_CACHE)
  @ApiOperation({ summary: 'List live 18+ listings (members only)' })
  @ApiOkResponse({
    description:
      'Up to 100 directory cards, each with `isAdultsOnly: true`, in the grid order. Accepts `cat` and `q` only.',
  })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  listAdultDirectory(@Query() query: ListAdultDirectoryQuery) {
    return this.directoryService.listAdultDirectory(query);
  }

  // Directory detail: declared AFTER the static `spaces`/`safe-spaces` routes
  // so route matching resolves those literally.
  //
  // The `upcoming` block lists the venue's `public` and `members` gatherings.
  // The four narrower tiers (`invite_only`, `network`, `extended_network`,
  // `community`) never appear: their audience is a per-viewer computation a
  // venue page does not make.
  @Get(':slug')
  @Header('Cache-Control', MEMBER_ONLY_READ_CACHE)
  @Header('CDN-Cache-Control', MEMBER_ONLY_READ_CACHE)
  @ApiOperation({
    summary: 'Get a live directory listing by slug (members only)',
  })
  @ApiOkResponse({ description: 'The directory detail.' })
  @ApiNotFoundResponse({ description: 'No live listing with that slug.' })
  @ApiUnauthorizedResponse({ description: 'Not signed in.' })
  @ApiForbiddenResponse({ description: 'Not an active member.' })
  getDirectoryListing(
    @CurrentUser() user: CurrentUserData,
    @Param('slug') slug: string,
  ) {
    // The class guard admitted an active member, so the member variant
    // always applies. The viewer id reaches two blocks: the `team` block,
    // which drops personas and members that have a block with this caller and
    // members who hid their profile from this caller, and the embedded
    // `reviews`, which carry this caller's own `hasVoted` on each review.
    return this.directoryService.getDirectoryBySlug(slug, user.userId);
  }

  // Paginated reviews for a listing. The class guard admitted an active
  // member, so an 18+ listing's reviews load too. Each review carries
  // `hasVoted` for this caller, so the response stays `private, no-store`.
  @Get(':slug/reviews')
  @Header('Cache-Control', MEMBER_ONLY_READ_CACHE)
  @Header('CDN-Cache-Control', MEMBER_ONLY_READ_CACHE)
  @ApiOperation({
    summary: 'List paginated reviews for a live listing (members only)',
  })
  @ApiOkResponse({
    description:
      'A page of reviews, each with `hasVoted` for the reading member.',
  })
  @ApiNotFoundResponse({ description: 'No live listing with that slug.' })
  @ApiUnauthorizedResponse({ description: 'Not signed in.' })
  @ApiForbiddenResponse({ description: 'Not an active member.' })
  listReviews(
    @CurrentUser() user: CurrentUserData,
    @Param('slug') slug: string,
    @Query('page') page?: string,
  ) {
    return this.directoryService.listReviews(
      slug,
      user.userId,
      page ? Number(page) : undefined,
    );
  }

  // Member-gated: leave a review. The class guard admits active members;
  // `NotRestrictedGuard` also turns away a restricted account. State-changing,
  // so it also requires the global CSRF token like every other mutation.
  @Post(':slug/reviews')
  @UseGuards(NotRestrictedGuard)
  @ApiOperation({ summary: 'Leave a review on a live listing' })
  @ApiCreatedResponse({ description: 'The created review.' })
  @ApiNotFoundResponse({ description: 'No live listing with that slug.' })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  addReview(
    @CurrentUser() user: CurrentUserData,
    @Param('slug') slug: string,
    @Body() dto: CreateListingReviewDto,
  ) {
    return this.directoryService.addReview(slug, user.userId, dto);
  }

  // Member-gated: the REVIEWER edits their own review. Slug-keyed and living
  // here rather than under `/listings/:ref`, for the same reason `addReview`
  // is: `ref` is the OWNER-scoped identifier, a reviewer is by definition not
  // the owner (owners cannot review their own listing), and this action is
  // reached from this same detail page, which only ever holds the slug.
  //
  // The owner's `PATCH /listings/:ref/reviews/:reviewId/reply` is the
  // deliberate mirror image of this: two different people, editing two
  // different parts of the same row, through the namespace each of them
  // actually has an identifier for.
  @Patch(':slug/reviews/:reviewId')
  @UseGuards(NotRestrictedGuard)
  @ApiOperation({ summary: 'Edit your own review on a live listing' })
  @ApiOkResponse({ description: 'The updated review.' })
  @ApiNotFoundResponse({ description: 'No live listing or review found.' })
  @ApiForbiddenResponse({ description: 'The review is not yours.' })
  @ApiBadRequestResponse({
    description: 'Malformed review id, or the review is empty.',
  })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  updateReview(
    @CurrentUser() user: CurrentUserData,
    @Param('slug') slug: string,
    @Param('reviewId', ParseUUIDPipe) reviewId: string,
    @Body() dto: UpdateReviewDto,
  ) {
    return this.directoryService.updateReview(slug, reviewId, user.userId, dto);
  }

  // Member-gated: mark a review helpful. Idempotent, so a double-tap answers
  // with the same count rather than a 409 — see `DirectoryService.voteHelpful`.
  //
  // `HttpCode(200)` rather than the POST default of 201: repeating this request
  // creates nothing the second time, and answering "201 Created" to a call that
  // created nothing describes the wrong thing.
  //
  // Throttled loosely. The write is one `ON CONFLICT DO NOTHING` insert plus a
  // single-review recount, and the button is meant to be pressed; the limit is
  // here to stop a script, not to ration honest use. Mirrors
  // `POST /listings/:ref/confirm-details`, which makes the same argument.
  @Post(':slug/reviews/:reviewId/helpful')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 30, ttl: seconds(60) } })
  @ApiOperation({ summary: 'Mark a review helpful' })
  @ApiOkResponse({ description: 'The refreshed helpful count.' })
  @ApiNotFoundResponse({ description: 'No live listing or review found.' })
  @ApiBadRequestResponse({
    description: 'Malformed review id, or you cannot vote on your own review.',
  })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  voteHelpful(
    @CurrentUser() user: CurrentUserData,
    @Param('slug') slug: string,
    @Param('reviewId', ParseUUIDPipe) reviewId: string,
  ) {
    return this.directoryService.voteHelpful(slug, reviewId, user.userId);
  }

  // Member-gated: take a helpful vote back. Also idempotent — withdrawing a
  // vote that was never cast answers with the unchanged count. Returns the
  // refreshed count rather than 204, so the client can render the new number
  // without a follow-up read.
  @Delete(':slug/reviews/:reviewId/helpful')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 30, ttl: seconds(60) } })
  @ApiOperation({ summary: 'Withdraw your helpful vote on a review' })
  @ApiOkResponse({ description: 'The refreshed helpful count.' })
  @ApiNotFoundResponse({ description: 'No live listing or review found.' })
  @ApiBadRequestResponse({ description: 'Malformed review id.' })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  withdrawHelpfulVote(
    @CurrentUser() user: CurrentUserData,
    @Param('slug') slug: string,
    @Param('reviewId', ParseUUIDPipe) reviewId: string,
  ) {
    return this.directoryService.withdrawHelpfulVote(
      slug,
      reviewId,
      user.userId,
    );
  }

  // Member-gated: propose a correction to this listing ("suggest an edit"),
  // landing in the moderator queue (`GET /admin/listings/edit-suggestions`).
  // Slug-keyed like `addReview` above, NOT `ref`-keyed — this is a non-owner
  // action reached from this same detail page, which only ever has
  // the `slug` (`ref` lives solely on the owner-scoped `ListingDTO`, 403'd
  // for a non-owner caller — see `ListingEditSuggestionsService.submit`'s
  // doc comment). The class guard admits active members, as for every route
  // here.
  @Post(':slug/edit-suggestions')
  @ApiOperation({
    summary: 'Suggest an edit to a live listing (moderator queue)',
  })
  @ApiCreatedResponse({
    description: 'The created edit suggestion id and status.',
  })
  @ApiNotFoundResponse({ description: 'No live listing with that slug.' })
  @ApiBadRequestResponse({
    description: 'You own the listing, or the message is empty.',
  })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  suggestEdit(
    @CurrentUser() user: CurrentUserData,
    @Param('slug') slug: string,
    @Body() dto: CreateEditSuggestionDto,
  ) {
    return this.editSuggestionsService.submit(slug, user.userId, dto);
  }
}
