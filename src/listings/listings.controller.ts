import {
  Body,
  Controller,
  Delete,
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
import { Throttle, seconds } from '@nestjs/throttler';
import {
  CurrentUser,
  CurrentUserData,
} from '../auth/decorators/current-user.decorator';
import { ActiveMemberGuard } from '../auth/guards/active-member.guard';
import { NotRestrictedGuard } from '../auth/guards/not-restricted.guard';
import { Feature } from '../common/feature.decorator';
import { UserStatus } from '../users/entities/user.entity';
import { AnswerListingQuestionDto } from './dto/answer-listing-question.dto';
import { CreateListingClaimDto } from './dto/create-listing-claim.dto';
import { CreateListingDto } from './dto/create-listing.dto';
import { DisputeListingDto } from './dto/dispute-listing.dto';
import { ListOwnerListingHistoryQuery } from './dto/list-owner-listing-history.query';
import { SimilarListingsQuery } from './dto/similar-listings.query';
import { ListMyListingsQuery } from './dto/list-my-listings.query';
import { ReplyToReviewDto } from './dto/reply-to-review.dto';
import { UpdateListingDto } from './dto/update-listing.dto';
import { UpdateListingPhotoFramingDto } from './dto/update-listing-photo-framing.dto';
import { UpdateListingVisibilityDto } from './dto/update-listing-visibility.dto';
import { UpdateOperatingStateDto } from './dto/update-operating-state.dto';
import { toListingClaimPolicyDTO } from './listing-claim-policy';
import { ListingClaimsService } from './listing-claims.service';
import { ListingOwnerPendingService } from './listing-owner-pending.service';
import { ListingVenueEventsService } from './listing-venue-events.service';
import { ListingPhotoFramingResult, ListingsService } from './listings.service';
import { MySuggestedListingsService } from './my-suggested-listings.service';
import {
  ApiBadRequestResponse,
  ApiConflictResponse,
  ApiCookieAuth,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { AcceptsStorageKeys } from '../storage/accepts-storage-keys.decorator';

/**
 * Member business directory listings (spec §3 Tier 4 "listings").
 * `GET/PATCH/DELETE /listings/:ref` are the caller's own submission-tracking
 * view (403 for a non-owner ref), not a public directory browse. FE:
 * `listings.api.ts`.
 *
 * THREE TIERS OF ACCESS live on this class, and every route says which one it
 * is in a comment above it:
 *
 *  - OWNER ONLY (`ListingsService.loadOwnedOr404`): `DELETE /:ref` and
 *    `POST /:ref/questions/:id/answer`. Deleting the business's page, and
 *    answering the moderator's private compliance thread.
 *  - OWNER OR CO-MANAGER (`ListingsService.loadOwnedOrCoManagedOr404`):
 *    everything else `:ref`-scoped. A listing has exactly one `owner_id`, so a
 *    venue run by two people shares its page through an invited, accepted
 *    co-manager seat (`ListingCoManagersController`). A co-manager's responses
 *    are redacted of the owner's personal fields and their writes to those
 *    fields are refused — see `listing-owner-personal-fields.ts`.
 *  - ANY ACTIVE MEMBER: `dispute`, `claim`.
 *
 * There is deliberately NO role-gated route left on this class: the
 * moderator/admin surface moved to `AdminListingsController`
 * (`/admin/listings/*`) so the whole class shares one guard shape instead of
 * mixing three (BE-HSG-29). Owner and co-manager gates are not role gates.
 *
 * `mine` is declared before `:ref` so Nest/Express's route matching resolves
 * `GET /listings/mine` as the literal segment rather than the `:ref` param
 * (mirrors every other domain's "static path before dynamic param" ordering).
 */
@Feature('listings')
@ApiTags('Listings')
@ApiCookieAuth()
@Controller('listings')
@UseGuards(ActiveMemberGuard)
export class ListingsController {
  constructor(
    private readonly listingsService: ListingsService,
    private readonly listingClaimsService: ListingClaimsService,
    // C8: what is currently waiting on a listing, for the person who owns it.
    private readonly listingOwnerPendingService: ListingOwnerPendingService,
    // LOC-16: the gatherings other members have attached to this venue, and
    // the owner's confirm/detach over them.
    private readonly listingVenueEventsService: ListingVenueEventsService,
    // PRD-434: the places the caller suggested, which `mine` never returned
    // because a suggestion is held by the platform.
    private readonly mySuggestedListingsService: MySuggestedListingsService,
  ) {}

  @Post()
  @UseGuards(NotRestrictedGuard)
  @ApiOperation({ summary: 'Create a business listing for the current member' })
  @ApiCreatedResponse({ description: 'The newly created listing.' })
  @ApiConflictResponse({
    description: 'Could not allocate a unique listing reference.',
  })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  create(@CurrentUser() user: CurrentUserData, @Body() dto: CreateListingDto) {
    return this.listingsService.create(user.userId, dto);
  }

  // Every listing the caller OWNS plus every listing they CO-MANAGE, each row
  // carrying `managementRole` so the two are told apart. Without the co-managed
  // ones the feature would be unreachable: every management route is keyed by
  // `ref`, and this is the only endpoint that tells a member what their refs
  // are.
  @Get('mine')
  @ApiOperation({
    summary: 'List the listings the current member owns or co-manages',
  })
  @ApiOkResponse({
    description:
      "Paginated page of the member's listings, each tagged owner or co_manager.",
  })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  listMine(
    @CurrentUser() user: CurrentUserData,
    @Query() query: ListMyListingsQuery,
  ) {
    return this.listingsService.listMine(user.userId, query);
  }

  // "Run by one of your businesses": every listing the caller owns or
  // co-manages that can take a new "Run by" link on a gathering, sorted by
  // name, each with its kind and (for a mobile listing) its meeting point.
  // Declared before `:ref` so the literal `managed` segment never resolves
  // as a ref.
  @Get('managed')
  @ApiOperation({
    summary:
      'List the listings the current member can name as running an event',
  })
  @ApiOkResponse({
    description:
      'Live listings the member owns or co-manages, sorted by name, each with its kind and meeting point.',
  })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  listManaged(@CurrentUser() user: CurrentUserData) {
    return this.listingsService.listManaged(user.userId);
  }

  // Live dedupe search for the wizard (item #5): up to five live listings
  // matching the typed name or sitting within ~150m of a resolved pin.
  // Declared before `:ref` so Nest resolves the literal `similar` segment
  // rather than treating it as a `:ref` value.
  @Get('similar')
  @Throttle({ default: { limit: 40, ttl: seconds(60) } })
  @ApiOperation({
    summary: 'Find near-duplicate listings by name or proximity',
  })
  @ApiOkResponse({ description: 'Up to five similar listings.' })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  findSimilar(
    @Query() query: SimilarListingsQuery,
    @CurrentUser() user: CurrentUserData,
  ) {
    return this.listingsService.findSimilar(
      query.name,
      query.lat,
      query.lng,
      query.excludeRef,
      { isActiveMember: (user.status as UserStatus) === UserStatus.Active },
    );
  }

  // What the claim flow is allowed to promise, served as data rather than
  // restated in a component. Declared before `:ref` so Nest resolves the
  // literal segment, same reason as `mine`/`similar` above.
  //
  // A constant with no database read behind it, but it belongs on the server
  // all the same: `POST /listings/:ref/claim` returns the same turnaround on
  // every claim DTO, and a frontend copy of the number would eventually
  // disagree with the one the claimant's own status line counts down against.
  @Get('claim-policy')
  @ApiOperation({
    summary:
      'How long a listing claim takes to review, and what evidence helps',
  })
  @ApiOkResponse({
    description: 'The published turnaround in days plus the evidence hints.',
  })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  claimPolicy() {
    return toListingClaimPolicyDTO();
  }

  // The caller's own claims, newest first, each carrying how long it has been
  // waiting and the date a decision was promised by. Two segments, so it can
  // never be confused with the one-segment `:ref` route above.
  @Get('claims/mine')
  @ApiOperation({ summary: "List the caller's own listing ownership claims" })
  @ApiOkResponse({
    description:
      'The caller’s claims, newest first, with their age, the date a ' +
      'decision was promised by, and the target listing’s public slug so ' +
      'each one links straight to its directory page.',
  })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  listMyClaims(@CurrentUser() user: CurrentUserData) {
    return this.listingClaimsService.listMine(user.userId);
  }

  // PRD-434: the places the caller suggested for the directory (stored with
  // `ownerId` null and the caller on `suggestedByUserId`), each with where it
  // stands now. Two segments, like `claims/mine`, so it can never be read as
  // the one-segment `:ref` route below, and no `:ref/<literal>` GET ends in
  // `mine`.
  @Get('suggestions/mine')
  @ApiOperation({
    summary: 'List the places the current member suggested for the directory',
  })
  @ApiOkResponse({
    description:
      'Paginated page of the caller’s suggestions, newest first, each with ' +
      'its review state, who holds it now, and its public slug once it is ' +
      'published.',
  })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  listMySuggestions(
    @CurrentUser() user: CurrentUserData,
    @Query() query: ListMyListingsQuery,
  ) {
    return this.mySuggestedListingsService.listMine(user.userId, query.page);
  }

  // OWNER OR CO-MANAGER (`loadOwnedOrCoManagedOr404`). A co-manager's copy is
  // redacted of the eight owner-personal fields and tagged
  // `managementRole: 'co_manager'`.
  @Get(':ref')
  @ApiOperation({
    summary: 'Get a listing the caller owns or co-manages, by reference',
  })
  @ApiOkResponse({
    description:
      'The listing, redacted of the owner’s personal fields for a co-manager.',
  })
  @ApiNotFoundResponse({ description: 'No listing with that reference.' })
  @ApiForbiddenResponse({
    description: 'The listing is not owned by the caller.',
  })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  get(@CurrentUser() user: CurrentUserData, @Param('ref') ref: string) {
    return this.listingsService.getByRef(ref, user.userId);
  }

  // OWNER OR CO-MANAGER (`loadOwnedOrCoManagedOr404`, the same gate as
  // `get`/`update`, NOT a `RolesGuard` route): C3, the management view of the
  // listing's moderation history. Someone editing a live listing has to see
  // what has already happened to it, including the `owner_edited` rows their
  // own edits write. The moderator's view of the same table is
  // `GET /admin/listings/:ref/history`; the two envelopes agree field for
  // field except where this one deliberately differs. The actor is named only
  // for the current team's own actions after the latest ownership transfer,
  // and only when the actor is the owner or holds an accepted co-manager seat
  // that is live or ended after that transfer. Earlier team actions read as
  // the previous team, with their reason withheld; staff actions, and team
  // actions by anyone outside the team, read as moderation. Human-typed
  // reason text is withheld, and `hasModeratorNote` is set only where that
  // note was DM'd to the owner. The Q&A thread starts at the latest transfer.
  // The one wider field is `changedFields`, which lists the properties an
  // owner edit or an applied suggestion changed. See
  // `owner-listing-history.dto.ts` for the rule and
  // `ListingsService.getOwnerListingHistory` for why.
  @Get(':ref/history')
  @ApiOperation({
    summary: "Get the moderation history of one of the member's own listings",
  })
  @ApiOkResponse({
    description:
      'Moderation events (paginated) and the Q&A thread, both newest first.',
  })
  @ApiNotFoundResponse({
    description: 'No listing with that reference owned by the caller.',
  })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  getOwnHistory(
    @CurrentUser() user: CurrentUserData,
    @Param('ref') ref: string,
    @Query() query: ListOwnerListingHistoryQuery,
  ) {
    return this.listingsService.getOwnerListingHistory(
      ref,
      user.userId,
      query.page,
    );
  }

  // OWNER OR CO-MANAGER (`loadOwnedOrCoManagedOr404`, same gate again): C8,
  // everything currently awaiting a decision on the listing: pending edit
  // suggestions, pending ownership claims, open disputes, and the moderator
  // questions they have not answered yet. Counts come back alongside the items
  // so a badge never has to fetch the bodies.
  @Get(':ref/pending')
  @ApiOperation({
    summary: "List what is pending on one of the member's own listings",
  })
  @ApiOkResponse({
    description: 'Pending items and their counts, each list newest first.',
  })
  @ApiNotFoundResponse({
    description: 'No listing with that reference owned by the caller.',
  })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  getOwnPending(
    @CurrentUser() user: CurrentUserData,
    @Param('ref') ref: string,
  ) {
    return this.listingOwnerPendingService.getPendingForOwner(ref, user.userId);
  }

  // OWNER OR CO-MANAGER (`loadOwnedOrCoManagedOr404`, the operating-state
  // write's own gate): ENG-742, the listings the editor offers as a moved
  // business's new home. Every row passes the same rule the operating-state
  // write applies to `movedToListingId`, so the picker never offers a listing
  // the save would refuse. Two segments, so no collision with `@Get(':ref')`.
  @Get(':ref/moved-to-candidates')
  @ApiOperation({
    summary: 'List the listings a moved business can point at as its new home',
  })
  @ApiOkResponse({
    description:
      'Other live listings the caller owns or co-manages, shown by their owner, sorted by name.',
  })
  @ApiNotFoundResponse({
    description: 'No listing with that reference the caller manages.',
  })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  listMovedToCandidates(
    @CurrentUser() user: CurrentUserData,
    @Param('ref') ref: string,
  ) {
    return this.listingsService.listMovedToCandidates(ref, user.userId);
  }

  // ── LOC-16: the gatherings other members have attached to this venue ─────
  //
  // OWNER ONLY (`ListingVenueEventsService.loadOwnedOr404`), unlike the
  // co-manager-allowed routes around it. Consenting to have the business's
  // name attached to a stranger's event sits with the acts `loadOwnedOr404`
  // already fences off, not with running the page day to day. See the
  // service's class doc.
  //
  // Three segments, so no collision with the two-segment `@Get(':ref')`
  // declared above; the declaration order here is not load-bearing.
  @Get(':ref/venue-events')
  @ApiOperation({
    summary: 'List the events attached to a venue the caller owns',
  })
  @ApiOkResponse({
    description:
      'Upcoming events at this venue, split pending vs confirmed, soonest first.',
  })
  @ApiNotFoundResponse({
    description: 'No listing with that reference owned by the caller.',
  })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  listVenueEvents(
    @CurrentUser() user: CurrentUserData,
    @Param('ref') ref: string,
  ) {
    return this.listingVenueEventsService.listForOwner(ref, user.userId);
  }

  // OWNER ONLY: yes, this gathering may say it is happening here. Idempotent,
  // so a double press is not an error.
  @Post(':ref/venue-events/:eventId/confirm')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Confirm an event attached to a venue you own' })
  @ApiOkResponse({ description: 'The confirmed attachment.' })
  @ApiBadRequestResponse({ description: 'Malformed event id.' })
  @ApiNotFoundResponse({
    description: 'No such listing owned by the caller, or no such event.',
  })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  confirmVenueEvent(
    @CurrentUser() user: CurrentUserData,
    @Param('ref') ref: string,
    @Param('eventId', ParseUUIDPipe) eventId: string,
  ) {
    return this.listingVenueEventsService.confirm(ref, eventId, user.userId);
  }

  // OWNER ONLY: take my business's name off this. Unlinks the venue; never
  // deletes the gathering, which keeps its free-text venue string (the
  // business's name is copied into it when the host left it empty).
  @Delete(':ref/venue-events/:eventId')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Detach an event from a venue you own' })
  @ApiOkResponse({
    description: 'The detached event and the venue string it kept.',
  })
  @ApiBadRequestResponse({ description: 'Malformed event id.' })
  @ApiNotFoundResponse({
    description: 'No such listing owned by the caller, or no such event.',
  })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  detachVenueEvent(
    @CurrentUser() user: CurrentUserData,
    @Param('ref') ref: string,
    @Param('eventId', ParseUUIDPipe) eventId: string,
  ) {
    return this.listingVenueEventsService.detach(ref, eventId, user.userId);
  }

  // OWNER OR CO-MANAGER (`loadOwnedOrCoManagedOr404`): the listing's content,
  // which is the largest thing a co-manager exists to do — hours, hours
  // exceptions, photos and the gallery, services, accessibility answers and
  // tags are all fields on this one PATCH.
  //
  // A CO-MANAGER'S PATCH CARRYING AN OWNER-PERSONAL FIELD IS REFUSED WITH 403
  // before anything is merged. Hiding those fields on read while leaving them
  // patchable would be a hole rather than a policy; see
  // `listing-owner-personal-fields.ts` for the eight fields and the argument
  // for refusing rather than dropping them.
  @AcceptsStorageKeys('shared-upload')
  @Patch(':ref')
  @UseGuards(NotRestrictedGuard)
  @ApiOperation({ summary: 'Update a listing the caller owns or co-manages' })
  @ApiOkResponse({ description: 'The updated listing.' })
  @ApiNotFoundResponse({ description: 'No listing with that reference.' })
  @ApiForbiddenResponse({
    description:
      'A co-manager tried to change one of the owner’s personal fields.',
  })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  update(
    @CurrentUser() user: CurrentUserData,
    @Param('ref') ref: string,
    @Body() dto: UpdateListingDto,
  ) {
    return this.listingsService.update(ref, user.userId, dto);
  }

  // OWNER OR CO-MANAGER (same `loadOwnedOrCoManagedOr404` check as `update`
  // above, NOT a `RolesGuard` route): the business telling the directory
  // whether it is still trading. This is the OWNER's report about their own venue, which is
  // why it lives here and not on `AdminListingsController` next to the
  // moderation `status` routes. It never moves `status` and never sends the
  // listing back for review.
  //
  // SEC-148. It publishes a note and a forwarding address on the public
  // page, so a restricted member is refused like on `PATCH :ref`.
  @Patch(':ref/operating-state')
  @UseGuards(NotRestrictedGuard)
  @ApiOperation({
    summary: "Set a listing's operating state (open, closed, moved)",
  })
  @ApiOkResponse({ description: 'The listing with its new operating state.' })
  @ApiNotFoundResponse({ description: 'No listing with that reference.' })
  @ApiForbiddenResponse({
    description:
      'The listing is not owned by the caller, or the caller is restricted.',
  })
  @ApiBadRequestResponse({
    description:
      'A moved listing needs a destination. Any successor listing must be a different listing the caller owns or co-manages (`code: MOVED_TO_LISTING_NOT_YOURS`, also for one that does not exist) and must be live (`code: MOVED_TO_LISTING_NOT_LIVE`).',
  })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  setOperatingState(
    @CurrentUser() user: CurrentUserData,
    @Param('ref') ref: string,
    @Body() dto: UpdateOperatingStateDto,
  ) {
    return this.listingsService.setOperatingState(ref, user.userId, dto);
  }

  // OWNER OR CO-MANAGER (same `loadOwnedOrCoManagedOr404` check as `update`
  // above): pause or resume the listing's appearance in the directory.
  // Reversible and destroys nothing, which is what separates it from
  // `DELETE /:ref` below, and why it is not owner-only.
  //
  // NOT to be confused with `listings.visibility`, which is the owner's own
  // identity-disclosure choice and one of the eight fields a co-manager can
  // neither read nor write.
  //
  // Sits beside `operating-state` and answers a different question. That one
  // is the business reporting whether it is still trading; this one is the
  // owner deciding whether their listing is currently shown. Overloading
  // either onto the other would have made "we are closed this month" and
  // "please take my entry down for a bit" the same statement, and they are
  // not. It never moves `status` and never sends the listing back for review.
  //
  // A hidden listing keeps every review, photo and badge it had, and the owner
  // still reaches it here and on `GET /listings/mine` to put it back.
  @Patch(':ref/visibility')
  @ApiOperation({
    summary: "Hide or show one of the member's own listings in the directory",
  })
  @ApiOkResponse({ description: 'The listing with its new visibility.' })
  @ApiNotFoundResponse({ description: 'No listing with that reference.' })
  @ApiForbiddenResponse({
    description: 'The listing is not owned by the caller.',
  })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  setDirectoryVisibility(
    @CurrentUser() user: CurrentUserData,
    @Param('ref') ref: string,
    @Body() dto: UpdateListingVisibilityDto,
  ) {
    return this.listingsService.setDirectoryVisibility(ref, user.userId, dto);
  }

  // OWNER OR CO-MANAGER (same `loadOwnedOrCoManagedOr404` check as `update`
  // above): reposition the photos of a LIVE listing. A narrow write that
  // touches only each photo's framing, so it leaves review state and every
  // other field alone, which is why a live listing can be reframed without
  // going back to the queue the way a full `PATCH /:ref` edit would.
  //
  // The body names images by key, and the owner and the co-managers upload
  // into the same gallery, so this handler is on `SHARED_UPLOAD_HANDLERS`
  // (`storage/shared-upload-handlers.ts`). That allowance is paired with the
  // service check that every named image is already in the listing's gallery
  // (`ListingsService.savePhotoFraming`), which is what keeps a caller from
  // attaching a file nobody put there.
  @AcceptsStorageKeys('shared-upload', 'listing-framing-reference-urls')
  @Patch(':ref/photo-framing')
  @UseGuards(NotRestrictedGuard)
  @Throttle({ default: { limit: 30, ttl: seconds(60) } })
  @ApiOperation({
    summary:
      'Reposition the gallery photos of a live listing the caller owns or co-manages',
  })
  @ApiOkResponse({
    description:
      'The whole updated gallery, each photo with its framing, so the client can patch its cached detail.',
  })
  @ApiNotFoundResponse({
    description: 'No listing with that reference (`code: LISTING_NOT_FOUND`).',
  })
  @ApiForbiddenResponse({
    description:
      'The caller neither owns nor co-manages the listing (`code: LISTING_NOT_MANAGER`).',
  })
  @ApiConflictResponse({
    description:
      'The listing is not live, so its photos cannot be repositioned yet (`code: LISTING_NOT_LIVE`).',
  })
  @ApiBadRequestResponse({
    description:
      'A named photo is not in the listing’s gallery (`code: PHOTO_NOT_IN_GALLERY`), or the body is malformed.',
  })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  updatePhotoFraming(
    @CurrentUser() user: CurrentUserData,
    @Param('ref') ref: string,
    @Body() dto: UpdateListingPhotoFramingDto,
  ): Promise<ListingPhotoFramingResult> {
    return this.listingsService.updatePhotoFraming(ref, user.userId, dto);
  }

  // OWNER OR CO-MANAGER: "still accurate". Stamps `detailsConfirmedAt` and changes
  // nothing else, so the directory can show when a listing was last vouched
  // for by the person who runs it. A POST rather than a PATCH because it
  // carries no body at all: the act IS the payload.
  //
  // Throttled loosely rather than tightly. It is meant to be pressed often and
  // costs one indexed SELECT plus one single-column UPDATE, so the limit is
  // here to stop a script hammering it, not to ration honest use.
  @Post(':ref/confirm-details')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 30, ttl: seconds(60) } })
  @ApiOperation({
    summary: "Confirm a listing's details are still accurate",
  })
  @ApiOkResponse({ description: 'The new confirmation timestamp.' })
  @ApiNotFoundResponse({ description: 'No listing with that reference.' })
  @ApiForbiddenResponse({
    description: 'The listing is not owned by the caller.',
  })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  confirmDetails(
    @CurrentUser() user: CurrentUserData,
    @Param('ref') ref: string,
  ) {
    return this.listingsService.confirmDetails(ref, user.userId);
  }

  // OWNER ONLY, and it stays on `loadOwnedOr404`. A hard delete of the page,
  // its reviews, its Q&A and its photo objects is the one act on a listing that
  // whoever comes next cannot undo, so it belongs to the one accountable owner.
  // A co-manager who needs the page to stop showing has `:ref/visibility`.
  @Delete(':ref')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: "Delete one of the member's own listings" })
  @ApiNoContentResponse({ description: 'The listing was deleted.' })
  @ApiNotFoundResponse({ description: 'No listing with that reference.' })
  @ApiForbiddenResponse({
    description: 'The listing is not owned by the caller.',
  })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  remove(@CurrentUser() user: CurrentUserData, @Param('ref') ref: string) {
    return this.listingsService.remove(ref, user.userId);
  }

  // OWNER OR CO-MANAGER (`loadOwnedOrCoManagedOr404`): posts or overwrites the
  // business's single public reply to a review. The reply publishes as the
  // venue either way, so nothing about which of the two typed it reaches the
  // public page.
  @Patch(':ref/reviews/:reviewId/reply')
  @UseGuards(NotRestrictedGuard)
  @ApiOperation({
    summary: "Post or overwrite the owner's public reply to a review",
  })
  @ApiOkResponse({ description: 'The review with the updated owner reply.' })
  @ApiNotFoundResponse({ description: 'No listing or review found.' })
  @ApiForbiddenResponse({
    description: 'The listing is not owned by the caller.',
  })
  @ApiBadRequestResponse({
    description: 'Malformed review id, or the reply is empty.',
  })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  replyToReview(
    @CurrentUser() user: CurrentUserData,
    @Param('ref') ref: string,
    @Param('reviewId', ParseUUIDPipe) reviewId: string,
    @Body() dto: ReplyToReviewDto,
  ) {
    return this.listingsService.replyToReview(ref, user.userId, reviewId, dto);
  }

  // Any active member (NOT owner-gated) can contest a listing, including the
  // named business when the entry misrepresents it (item #13). Files a
  // `listing_dispute` report through the shared report+moderation pipeline;
  // throttled like `POST /reports` since it is a report-filing surface.
  @Post(':ref/dispute')
  @Throttle({ default: { limit: 10, ttl: seconds(60) } })
  @ApiOperation({ summary: 'Dispute or claim a business listing' })
  @ApiCreatedResponse({
    description: 'The filed dispute (or the caller’s existing open dispute).',
  })
  @ApiNotFoundResponse({ description: 'No listing with that reference.' })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  dispute(
    @CurrentUser() user: CurrentUserData,
    @Param('ref') ref: string,
    @Body() dto: DisputeListingDto,
  ) {
    return this.listingsService.dispute(ref, user.userId, dto);
  }

  // Any active member (NOT owner-gated): request ownership of an EXISTING
  // listing the caller doesn't currently own — the real "claim this listing"
  // flow (as opposed to `POST /listings`, which always creates a brand-new
  // row). Lands in the moderator-reviewable queue (`GET /admin/listings/claims`
  // / `PATCH /admin/listings/claims/:id`); throttled like `dispute` above,
  // same rationale (a member-initiated moderation-queue filing surface).
  @Post(':ref/claim')
  @Throttle({ default: { limit: 10, ttl: seconds(60) } })
  @ApiOperation({ summary: 'Claim ownership of an existing business listing' })
  @ApiCreatedResponse({
    description: 'The filed claim (or the caller’s existing open claim).',
  })
  @ApiBadRequestResponse({
    description: 'The caller already owns this listing.',
  })
  @ApiNotFoundResponse({ description: 'No listing with that reference.' })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  claim(
    @CurrentUser() user: CurrentUserData,
    @Param('ref') ref: string,
    @Body() dto: CreateListingClaimDto,
  ) {
    return this.listingClaimsService.requestClaim(ref, user.userId, dto.note);
  }

  // OWNER ONLY, and it stays on `loadOwnedOr404` — the one route on this class
  // a reader might expect co-managers to reach and they do not. This is the
  // moderator's private compliance thread from review time, delivered as a DM
  // to `listing.ownerId` personally, and the questions are the vetting
  // questions (who are you to this business, what is your evidence). Answering
  // is the accountable owner speaking for themselves.
  //
  // A co-manager still SEES that one is waiting: `GET /:ref/pending` is
  // co-manager-allowed and counts the unanswered ones.
  @Post(':ref/questions/:id/answer')
  @UseGuards(NotRestrictedGuard)
  @ApiOperation({
    summary: "Owner answers a moderator's question about their listing",
  })
  @ApiOkResponse({ description: 'The answered question.' })
  @ApiNotFoundResponse({ description: 'No listing or question found.' })
  @ApiBadRequestResponse({ description: 'Malformed question id.' })
  @ApiForbiddenResponse({
    description: 'The listing is not owned by the caller.',
  })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  answerQuestion(
    @CurrentUser() user: CurrentUserData,
    @Param('ref') ref: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AnswerListingQuestionDto,
  ) {
    return this.listingsService.answerQuestion(
      ref,
      id,
      user.userId,
      dto.answer,
    );
  }
}
