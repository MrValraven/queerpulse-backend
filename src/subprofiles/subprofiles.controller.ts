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
  Put,
  Query,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { Throttle, seconds } from '@nestjs/throttler';
import {
  CurrentUser,
  CurrentUserData,
} from '../auth/decorators/current-user.decorator';
import { Public } from '../auth/decorators/public.decorator';
import { ActiveMemberGuard } from '../auth/guards/active-member.guard';
import {
  assertNotRestricted,
  NotRestrictedGuard,
} from '../auth/guards/not-restricted.guard';
import { OptionalJwtAuthGuard } from '../auth/guards/optional-jwt-auth.guard';
import { AnonymousPublicCacheInterceptor } from './anonymous-public-cache.interceptor';
import { ChangeSubprofileKindDTO } from './dto/change-subprofile-kind.dto';
import { CreateSubprofileDTO } from './dto/create-subprofile.dto';
import { EndorseDTO } from './dto/endorse.dto';
import { InviteCollaboratorDTO } from './dto/invite-collaborator.dto';
import { ListAudienceQuery } from './dto/list-audience.query';
import { ListSubprofileDirectoryQuery } from './dto/list-directory.query';
import { ListFollowingQuery } from './dto/list-following.query';
import { ListMadeTogetherQuery } from './dto/list-made-together.query';
import { ReorderSubprofilesDTO } from './dto/reorder-subprofiles.dto';
import { ReplaceAffiliationsDTO } from './dto/replace-affiliations.dto';
import { ReplaceItemsDTO } from './dto/replace-items.dto';
import { ReplaceSocialLinksDTO } from './dto/replace-social-links.dto';
import { UpdateSubprofileDTO } from './dto/update-subprofile.dto';
import { SubprofileVisibility } from './entities/subprofile.entity';
import { SubprofileInvitesService } from './subprofile-invites.service';
import { PersonaWallService } from './persona-wall.service';
import { SubprofileMadeTogetherService } from './subprofile-made-together.service';
import { SubprofilesService } from './subprofiles.service';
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
  ApiUnprocessableEntityResponse,
} from '@nestjs/swagger';
import {
  PUBLIC_READ_CACHE,
  PUBLIC_READ_CDN_CACHE,
} from '../common/public-read-cache';
import { AcceptsStorageKeys } from '../storage/accepts-storage-keys.decorator';

// M3 (fix round 2): `SubprofileVisibility`'s three levels, widest first.
// Backs `SubprofilesController.isNarrowingVisibilityOnly`'s current-versus-
// target comparison below: a target visibility narrows the persona's
// audience only when its rank here is STRICTLY greater than the persona's
// CURRENT stored rank. Fix round 1 instead compared the target alone against
// `Open` ("not Open, so it must be narrowing"), which missed that a
// currently-`private` persona set to `network` is a WIDENING: the exact
// direction the guard exists to block. Narrowing can only be known by
// reading the persona's current row, so the check now lives as a private
// method on the controller, which can call
// `subprofilesService.getOwnedDTO`.
const VISIBILITY_RANK: Record<SubprofileVisibility, number> = {
  [SubprofileVisibility.Open]: 0,
  [SubprofileVisibility.Network]: 1,
  [SubprofileVisibility.Private]: 2,
};

// ENG-451: the 409 the four editor writes answer when their
// `expectedEditVersion` is stale, or when the persona's link state, status or
// handle moved under the save. Nothing is written.
const PERSONA_EDIT_CONFLICT_DESCRIPTION =
  '`{ code: "PERSONA_EDIT_CONFLICT", currentEditVersion }`: someone else saved the persona after this editor loaded it (or its link, status or handle moved), so nothing was saved.';

// `ActiveMemberGuard` is bound at the CLASS level so no handler can silently
// miss it — previously `GET mine` and `GET :id` were only JWT-protected and
// skipped the active-member check. The genuinely public routes
// (`by-handle/:handle`, `public-handles`) carry `@Public()`, which this guard
// steps aside for (see `ActiveMemberGuard`), and re-attach best-effort auth via
// `OptionalJwtAuthGuard` where they need an optional `req.user`.
@ApiTags('Subprofiles')
@ApiCookieAuth()
@UseGuards(ActiveMemberGuard)
@Controller('subprofiles')
export class SubprofilesController {
  constructor(
    private readonly subprofilesService: SubprofilesService,
    private readonly subprofileInvitesService: SubprofileInvitesService,
    private readonly madeTogetherService: SubprofileMadeTogetherService,
    private readonly personaWall: PersonaWallService,
  ) {}

  // --- literal routes first, so 'mine'/'directory'/'by-handle' are never
  //     captured by the ':id' param route below. ----------------------------

  @Get('mine')
  @ApiOperation({ summary: 'List the current member’s own subprofiles' })
  @ApiOkResponse({
    description: 'The member’s subprofiles (owner-facing view).',
  })
  @ApiUnauthorizedResponse({ description: 'Not authenticated.' })
  listMine(@CurrentUser() user: CurrentUserData) {
    return this.subprofilesService.listMine(user.userId);
  }

  // Collection-level and owner-scoped, exactly like `GET mine` above: it acts
  // on the caller's whole list rather than on one persona, so it takes no
  // `:id` and needs no per-persona membership gate beyond the class-level
  // `ActiveMemberGuard` (the service resolves the caller's own membership
  // rows and refuses any id outside them). A literal route, so it sits up
  // here with `mine`/`directory` and is never swallowed by `:id` below.
  // M4 (fix round 1): NOT `NotRestrictedGuard`-gated. Reordering the caller's
  // own, already-published personas reorders a list the caller already fully
  // controls; it adds no reader-visible content of its own, so it reads
  // closer to the guard contract's "own profile and account settings" (open)
  // than to content another member or the public reads for the first time.
  @Put('order')
  @ApiOperation({
    summary: 'Reorder the current member’s own personas',
  })
  @ApiOkResponse({
    description: 'The order was saved.',
  })
  @ApiBadRequestResponse({
    description:
      'ids is not a complete permutation of your personas (wrong length, ' +
      'a duplicate, or an id you do not belong to).',
  })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  async reorderMine(
    @CurrentUser() user: CurrentUserData,
    @Body() dto: ReorderSubprofilesDTO,
  ): Promise<{ ok: true }> {
    await this.subprofilesService.reorderMine(user.userId, dto.ids);
    return { ok: true };
  }

  @Get('directory')
  @ApiOperation({ summary: 'Browse the public subprofile directory' })
  @ApiOkResponse({
    description:
      'Directory cards matching the query and the sidebar filters; page 1 ' +
      'also carries the facet counts for every filter option.',
  })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  directory(
    @CurrentUser() user: CurrentUserData,
    @Query() query: ListSubprofileDirectoryQuery,
  ) {
    return this.subprofilesService.directory(query, user.userId);
  }

  // "Made together" strip: recent work where one persona credited another.
  // A literal route, so it sits up here with `directory` and is never
  // swallowed by the `:id` param route below. Members only (the class-level
  // `ActiveMemberGuard`, no `@Public()`), viewer-dependent because blocks
  // change what a viewer may see, so it carries no shared cache interceptor.
  @Get('made-together')
  @ApiOperation({
    summary: 'Recent work where one persona credited another',
  })
  @ApiOkResponse({
    description:
      '`{ items }`: up to `limit` (default 8, max 12) cards, newest first, ' +
      'one per pair of personas and at most two per persona. Each card ' +
      'names both personas by display name and handle only.',
  })
  @ApiBadRequestResponse({
    description: '`limit` is not an integer from 1 to 12.',
  })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  madeTogether(
    @CurrentUser() user: CurrentUserData,
    @Query() query: ListMadeTogetherQuery,
  ) {
    return this.madeTogetherService.list(user.userId, query.limit);
  }

  // The persona wall on the People Directory hero: the admin picks first, then
  // the fill order, 0 to 9 directory cards. A literal route, so it sits up
  // here with `directory` and is never swallowed by the `:id` param route
  // below. Members only (the class-level `ActiveMemberGuard`, no `@Public()`),
  // viewer-dependent because blocks change what a viewer may see, so it
  // carries no shared cache interceptor.
  @Get('wall')
  @ApiOperation({ summary: 'The persona wall on the People Directory hero' })
  @ApiOkResponse({
    description:
      '`{ items }`: up to 9 directory cards in wall order, the admin picks ' +
      'first and then the fill order. Each card passes the same visibility ' +
      'rules as the directory for this viewer.',
  })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  wall(@CurrentUser() user: CurrentUserData) {
    return this.personaWall.publicWall(user.userId);
  }

  // The viewer's OWN following list (PRD-208). A literal route, so it sits up
  // here with `mine`/`directory` and is never swallowed by the `:id` param
  // route further down. Reads only the caller's own follows: there is no
  // `userId` parameter and no way to ask for somebody else's, because who a
  // member follows is theirs alone (the owner-facing `:id/followers` list is
  // the separate, co-owner-gated view of the same table).
  @Get('following')
  @ApiOperation({
    summary: 'List the personas the current member follows',
    description:
      'Each row is the directory portrait card plus `followedAt`. Page with ' +
      "`page` (offset) or with `before`, the previous page's `nextCursor`; " +
      'under a cursor `page` is ignored, and unfollowing in place never ' +
      'makes the next page skip a persona.',
  })
  @ApiOkResponse({
    description:
      'One page of followed personas, newest follow first: `items`, `total` ' +
      '(the full visible count), `page`, `pageSize` and `nextCursor` (the ' +
      '`before` value for the next page, null when nothing follows).',
  })
  @ApiBadRequestResponse({
    description:
      'FOLLOWING_CURSOR_INVALID: the `before` cursor is not one this server issued.',
  })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  listFollowing(
    @CurrentUser() user: CurrentUserData,
    @Query() query: ListFollowingQuery,
  ) {
    return this.subprofilesService.listFollowedPersonas(
      user.userId,
      query.page,
      query.before,
    );
  }

  // Public, best-effort auth: `@Public()` lifts the global mandatory JWT guard
  // (and the class-level `ActiveMemberGuard` steps aside for it too) and
  // `OptionalJwtAuthGuard` attaches `req.user` when a valid session cookie is
  // present, but never rejects an anonymous caller (mirrors
  // `IntakesController`'s `POST /intakes/:kind`). Needed so a signed-out
  // visitor on a `network` persona gets `403 { restrictedState: "members_only" }`
  // instead of a blanket 401 — the owner-only/private protections aren't
  // weakened, `SubprofilesService.buildPublicView` still gates every
  // non-owner viewer (Personas redesign Phase 1b Task 1). The response's
  // `Cache-Control` is CDN-cacheable ONLY for the anonymous, viewer-independent
  // view (see `AnonymousPublicCacheInterceptor`).
  @Public()
  @UseGuards(OptionalJwtAuthGuard)
  @UseInterceptors(AnonymousPublicCacheInterceptor)
  @Throttle({ default: { limit: 30, ttl: seconds(60) } })
  @Get('by-handle/:handle')
  @ApiOperation({
    summary: 'Get a subprofile by its handle (public view)',
  })
  @ApiOkResponse({ description: 'The subprofile’s public view.' })
  @ApiForbiddenResponse({
    description:
      'Restricted — response body is `{ restrictedState: "private" | "members_only" | "removed" }`.',
  })
  @ApiNotFoundResponse({
    description:
      'No subprofile with that handle, or an unpublished draft viewed by a non-owner. When the handle is one a persona renamed away from and the reclaim cooldown is still running, the body carries code PERSONA_MOVED and the current handle to redirect to.',
  })
  getByHandle(
    @CurrentUser() user: CurrentUserData | undefined,
    @Param('handle') handle: string,
  ) {
    return this.subprofilesService.getByHandle(handle, user);
  }

  // Public, unauthenticated: every crawlable persona handle, for the sitemap
  // generator + the Playwright prerenderer. `@Public()` bypasses the global JWT
  // guard and the class-level `ActiveMemberGuard` steps aside for it. Same
  // response for every anonymous caller, so it also carries a positive
  // `Cache-Control` — see AUDIT-2026-07-30.md §I "No CDN cache headers on
  // public GETs" / `caching-and-cost.md`.
  //
  // CONSUMER (this route is IN USE, do not delete it as orphaned):
  //   queerpulse/scripts/publicPaths.mjs  -> fetchSubprofilePublicPaths()
  //   called by queerpulse/scripts/generate-sitemap.mjs
  //   which runs from `pnpm build` alongside scripts/prerender.mjs.
  //
  // The caller is a BUILD-TIME script, never a runtime call from the SPA, so
  // this route has no call site anywhere in the frontend's `src/`. Any audit
  // that diffs backend routes against frontend `src/` call sites will report it
  // as unused. It is not. Checked and confirmed in use on 2026-08-26.
  //
  // What breaks if it is removed: every `/p/:handle` entry silently disappears
  // from the sitemap and the prerender set. `fetchSubprofilePublicPaths` never
  // fails the build (a demo or offline build has to succeed with no API), so a
  // 404 here degrades to zero persona URLs while the build still goes green and
  // persona pages quietly stop being crawlable. That script now logs a loud
  // `console.error` on failure to make the regression visible, though the build
  // still passes by design. Removing this route is a silent SEO regression.
  @Public()
  @Throttle({ default: { limit: 30, ttl: seconds(60) } })
  @Get('public-handles')
  @Header('Cache-Control', PUBLIC_READ_CACHE)
  @Header('CDN-Cache-Control', PUBLIC_READ_CDN_CACHE)
  @ApiOperation({
    summary:
      'List every crawlable persona handle (public, for sitemap/prerender)',
  })
  @ApiOkResponse({ description: 'All published persona handles.' })
  listPublicHandles() {
    return this.subprofilesService.listPublicHandles();
  }

  // --- invitee-scoped co-owner invites — literal 'invites/...' routes, must
  //     sit above ':id' below (else ':id' would capture 'invites'). ---------

  @Get('invites/mine')
  @ApiOperation({ summary: 'List co-owner invites sent to the current member' })
  @ApiOkResponse({ description: 'The member’s pending co-owner invites.' })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  listMyInvites(@CurrentUser() user: CurrentUserData) {
    return this.subprofileInvitesService.listMine(user.userId);
  }

  // M1 (fix round 1): accepting seats the caller on a shared roster and the
  // persona's mailbox, and notifies the persona's other co-owners: the same
  // "reaches other members" direction every other content-write route on
  // this controller is gated for. Matches the group-invite-accept precedent
  // (`messaging/messaging.controller.ts:290-291`), which is also guarded.
  @Post('invites/:inviteId/accept')
  @UseGuards(NotRestrictedGuard)
  @ApiOperation({ summary: 'Accept a co-owner invite' })
  @ApiCreatedResponse({ description: '`{ ok: true }` once accepted.' })
  @ApiNotFoundResponse({
    description: 'No invite addressed to you with that id.',
  })
  @ApiConflictResponse({ description: 'That invite is no longer pending.' })
  @ApiBadRequestResponse({ description: 'The persona is already full.' })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  async acceptInvite(
    @CurrentUser() user: CurrentUserData,
    @Param('inviteId', ParseUUIDPipe) inviteId: string,
  ): Promise<{ ok: true }> {
    await this.subprofileInvitesService.accept(user.userId, inviteId);
    return { ok: true };
  }

  @Post('invites/:inviteId/decline')
  @ApiOperation({ summary: 'Decline a co-owner invite' })
  @ApiCreatedResponse({ description: '`{ ok: true }` once declined.' })
  @ApiNotFoundResponse({
    description: 'No invite addressed to you with that id.',
  })
  @ApiConflictResponse({ description: 'That invite is no longer pending.' })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  async declineInvite(
    @CurrentUser() user: CurrentUserData,
    @Param('inviteId', ParseUUIDPipe) inviteId: string,
  ): Promise<{ ok: true }> {
    await this.subprofileInvitesService.decline(user.userId, inviteId);
    return { ok: true };
  }

  @Post()
  @ApiOperation({ summary: 'Create a subprofile' })
  @ApiCreatedResponse({
    description: 'The newly created subprofile (owner-facing view).',
  })
  @ApiBadRequestResponse({
    description: 'Invalid field (e.g. unknown accent, CTA pairing).',
  })
  @ApiConflictResponse({ description: 'Slug or handle already in use.' })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  create(
    @CurrentUser() user: CurrentUserData,
    @Body() dto: CreateSubprofileDTO,
  ) {
    return this.subprofilesService.create(user.userId, dto);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get one of your own subprofiles by id' })
  @ApiOkResponse({ description: 'The subprofile (owner-facing view).' })
  @ApiForbiddenResponse({ description: 'The subprofile is not yours.' })
  @ApiNotFoundResponse({ description: 'No subprofile with that id.' })
  @ApiUnauthorizedResponse({ description: 'Not authenticated.' })
  getOne(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.subprofilesService.getOwnedDTO(user.userId, id);
  }

  @AcceptsStorageKeys('shared-upload', 'persona')
  @Patch(':id')
  @ApiOperation({ summary: 'Update a subprofile’s core fields' })
  @ApiOkResponse({ description: 'The updated subprofile (owner-facing view).' })
  @ApiBadRequestResponse({
    description: 'Invalid field (e.g. unknown accent, CTA pairing).',
  })
  @ApiForbiddenResponse({
    description:
      'The subprofile is not yours, or you are restricted and this body ' +
      'changes more than a narrowing visibility switch.',
  })
  @ApiNotFoundResponse({ description: 'No subprofile with that id.' })
  @ApiConflictResponse({
    description: `Slug or handle already in use (\`HANDLE_TAKEN\` for a published rename), or ${PERSONA_EDIT_CONFLICT_DESCRIPTION}`,
  })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  async update(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateSubprofileDTO,
  ) {
    // M3 (fix round 1, revised fix round 2): every OTHER field on this PATCH
    // reaches other co-owners and, once published, the public (avatar,
    // cover, tagline, handle, skin, ...), so it keeps the same refusal
    // `NotRestrictedGuard` gives the rest of this controller's content
    // writes. A body that changes ONLY `visibility`, narrowing it (open ->
    // network/private, network -> private) against the persona's CURRENT
    // stored visibility, is the one exception: narrowing is a
    // take-down-direction privacy change, the same direction the guard
    // contract keeps open for unpublish/delete/leave
    // (`not-restricted.guard.ts`). `isNarrowingVisibilityOnly` below reads
    // that current row before deciding, so a same-value body and a widening
    // body both still refuse, along with every other field. This lives
    // inside the handler body, ENG-237-style (`messaging.controller.ts`'s
    // conversation PATCH); the `user.restricted` short-circuit means a
    // member who is not restricted never pays for the extra read.
    if (
      user.restricted &&
      !(await this.isNarrowingVisibilityOnly(user.userId, id, dto))
    ) {
      assertNotRestricted(user);
    }
    return this.subprofilesService.update(user.userId, id, dto);
  }

  // M3 (fix round 2): true only when `dto`'s one substantive field is
  // `visibility` AND the target is STRICTLY narrower than the persona's
  // CURRENT stored visibility (`VISIBILITY_RANK` above). Loads the current
  // row through `getOwnedDTO`, the same ownership/404 read `getOne` above
  // already uses, so this carries the identical 403/404 semantics. It never
  // rolls its own lookup. `expectedEditVersion` is the ENG-451 save
  // precondition the editor sends on every PATCH (Task 4); it changes no
  // field, so `{ visibility, expectedEditVersion }` still counts as
  // visibility-only. Returns `false` without the extra read for every other
  // body shape, so a restricted member editing any other field never pays
  // for this lookup.
  private async isNarrowingVisibilityOnly(
    userId: string,
    id: string,
    dto: UpdateSubprofileDTO,
  ): Promise<boolean> {
    const setKeys = (Object.keys(dto) as (keyof UpdateSubprofileDTO)[]).filter(
      (key) => key !== 'expectedEditVersion' && dto[key] !== undefined,
    );
    if (
      setKeys.length !== 1 ||
      setKeys[0] !== 'visibility' ||
      !dto.visibility
    ) {
      return false;
    }
    const current = await this.subprofilesService.getOwnedDTO(userId, id);
    return (
      VISIBILITY_RANK[dto.visibility] > VISIBILITY_RANK[current.visibility]
    );
  }

  // Same ownership check and restricted-member refusal as a non-visibility
  // PATCH (`update` above). Any co-owner may change the type, the same as
  // `displayName`.
  @Post(':id/kind')
  @HttpCode(HttpStatus.OK)
  @UseGuards(NotRestrictedGuard)
  @ApiOperation({ summary: 'Change a subprofile’s type within its family' })
  @ApiOkResponse({
    description:
      'The updated subprofile (owner-facing view), with editVersion raised by 1.',
  })
  @ApiForbiddenResponse({
    description: 'The subprofile is not yours, or you are restricted.',
  })
  @ApiNotFoundResponse({ description: 'No subprofile with that id.' })
  @ApiUnprocessableEntityResponse({
    description:
      '`{ code, message, ...details }`: PERSONA_KIND_UNCHANGED, PERSONA_KIND_OTHER_FAMILY `{ currentFamily, requestedFamily }`, PERSONA_KIND_STUDIO_TAKEN_DOWN `{ takenDownCount }`, PERSONA_KIND_STUDIO_RELEASES `{ releaseCount, requestedHasStudio }`.',
  })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  changeKind(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ChangeSubprofileKindDTO,
  ) {
    return this.subprofilesService.changeKind(user.userId, id, dto.kind);
  }

  @AcceptsStorageKeys('shared-upload', 'persona')
  @Put(':id/sections/:section')
  @UseGuards(NotRestrictedGuard)
  @ApiOperation({ summary: 'Replace all items in one section of a subprofile' })
  @ApiOkResponse({ description: 'The updated subprofile (owner-facing view).' })
  @ApiBadRequestResponse({
    description: 'Unknown section, or invalid items (e.g. multiple featured).',
  })
  @ApiForbiddenResponse({ description: 'The subprofile is not yours.' })
  @ApiNotFoundResponse({ description: 'No subprofile with that id.' })
  @ApiConflictResponse({ description: PERSONA_EDIT_CONFLICT_DESCRIPTION })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  replaceSection(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('section') section: string,
    @Body() dto: ReplaceItemsDTO,
  ) {
    return this.subprofilesService.replaceSection(
      user.userId,
      id,
      section,
      dto.items,
      dto.expectedEditVersion,
    );
  }

  @Put(':id/social-links')
  @UseGuards(NotRestrictedGuard)
  @ApiOperation({ summary: 'Replace a subprofile’s social links' })
  @ApiOkResponse({ description: 'The updated subprofile (owner-facing view).' })
  @ApiBadRequestResponse({ description: 'Invalid social links.' })
  @ApiForbiddenResponse({ description: 'The subprofile is not yours.' })
  @ApiNotFoundResponse({ description: 'No subprofile with that id.' })
  @ApiConflictResponse({ description: PERSONA_EDIT_CONFLICT_DESCRIPTION })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  replaceSocialLinks(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReplaceSocialLinksDTO,
  ) {
    return this.subprofilesService.replaceSocialLinks(
      user.userId,
      id,
      dto.items,
      dto.expectedEditVersion,
    );
  }

  @Put(':id/affiliations')
  @UseGuards(NotRestrictedGuard)
  @ApiOperation({
    summary: 'Replace a subprofile’s event/community affiliations',
  })
  @ApiOkResponse({ description: 'The updated subprofile (owner-facing view).' })
  @ApiBadRequestResponse({ description: 'Invalid affiliations.' })
  @ApiForbiddenResponse({ description: 'The subprofile is not yours.' })
  @ApiNotFoundResponse({ description: 'No subprofile with that id.' })
  @ApiConflictResponse({ description: PERSONA_EDIT_CONFLICT_DESCRIPTION })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  replaceAffiliations(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReplaceAffiliationsDTO,
  ) {
    return this.subprofilesService.replaceAffiliations(
      user.userId,
      id,
      dto.items,
      dto.expectedEditVersion,
    );
  }

  // The "Part of" picker's choices. Two segments under `:id`, so it cannot
  // collide with the single-segment literal GETs above (`mine`, `directory`,
  // `following`, `public-handles`) or with `invites/mine`.
  @Get(':id/affiliation-options')
  @ApiOperation({
    summary:
      'List the events and communities a subprofile’s owners can link under "Part of"',
  })
  @ApiOkResponse({
    description:
      'Communities the owners belong to (alphabetical), then events they are going to (newest start first), at most 100 of each.',
  })
  @ApiForbiddenResponse({ description: 'The subprofile is not yours.' })
  @ApiNotFoundResponse({ description: 'No subprofile with that id.' })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  listAffiliationOptions(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.subprofilesService.listAffiliationOptions(user.userId, id);
  }

  // The flash day event picker. Two segments under `:id`, like the route above.
  @Get(':id/flash-day-event-options')
  @ApiOperation({
    summary: 'List the events a tattoo persona can link to a flash day',
  })
  @ApiOkResponse({
    description:
      'Published public events the requester hosts, co-hosts or plays, upcoming soonest first, then past newest first, at most 100. Empty for an unlinked persona.',
  })
  @ApiForbiddenResponse({ description: 'The subprofile is not yours.' })
  @ApiNotFoundResponse({ description: 'No subprofile with that id.' })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  listFlashDayEventOptions(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.subprofilesService.listFlashDayEventOptions(user.userId, id);
  }

  @Post(':id/publish')
  @UseGuards(NotRestrictedGuard)
  @ApiOperation({ summary: 'Publish a subprofile' })
  @ApiCreatedResponse({
    description: 'The published subprofile (owner-facing view).',
  })
  @ApiForbiddenResponse({ description: 'The subprofile is not yours.' })
  @ApiNotFoundResponse({ description: 'No subprofile with that id.' })
  @ApiUnprocessableEntityResponse({
    description:
      'The persona is not ready to publish (unmet requirements or the handle was just taken).',
  })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  publish(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.subprofilesService.publish(user.userId, id);
  }

  @Post(':id/unpublish')
  @ApiOperation({ summary: 'Unpublish a subprofile back to draft' })
  @ApiCreatedResponse({
    description: 'The unpublished subprofile (owner-facing view).',
  })
  @ApiForbiddenResponse({ description: 'The subprofile is not yours.' })
  @ApiNotFoundResponse({ description: 'No subprofile with that id.' })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  unpublish(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.subprofilesService.unpublish(user.userId, id);
  }

  @Delete(':id')
  @ApiOperation({ summary: 'Delete a subprofile' })
  @ApiOkResponse({ description: '`{ ok: true }` once deleted.' })
  @ApiForbiddenResponse({ description: 'The subprofile is not yours.' })
  @ApiNotFoundResponse({ description: 'No subprofile with that id.' })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  async remove(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<{ ok: true }> {
    await this.subprofilesService.remove(user.userId, id);
    return { ok: true };
  }

  // --- co-owners — sit below every literal route above (':id' captures
  //     anything not already matched), but before the endorsement routes. ---

  @Get(':id/members')
  @ApiOperation({ summary: 'List the co-owners of a subprofile' })
  @ApiOkResponse({ description: 'The persona co-owners.' })
  @ApiForbiddenResponse({ description: 'You are not a co-owner.' })
  @ApiNotFoundResponse({ description: 'No subprofile with that id.' })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  listMembers(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.subprofilesService.listMembers(user.userId, id);
  }

  @Delete(':id/members/me')
  @ApiOperation({ summary: 'Leave a subprofile you co-own' })
  @ApiOkResponse({ description: '`{ ok: true }` once you have left.' })
  @ApiForbiddenResponse({ description: 'You are not a co-owner.' })
  @ApiNotFoundResponse({ description: 'No subprofile with that id.' })
  @ApiConflictResponse({
    description: 'You are the only owner — delete it instead.',
  })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  async leave(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<{ ok: true }> {
    await this.subprofilesService.leave(user.userId, id);
    return { ok: true };
  }

  // Creator-only: remove another co-owner from the persona (Task 4). Declared
  // AFTER `:id/members/me` so the literal `me` is never captured by this
  // `:slug` param route. The creator cannot remove themself here — self-leave
  // is `:id/members/me` above, and the last owner must delete the persona.
  @Delete(':id/members/:slug')
  @ApiOperation({
    summary: 'Remove a co-owner from a subprofile (creator only)',
  })
  @ApiOkResponse({ description: '`{ ok: true }` once removed.' })
  @ApiForbiddenResponse({
    description: 'Only the persona creator can remove co-owners.',
  })
  @ApiBadRequestResponse({
    description: 'You cannot remove yourself — delete the persona instead.',
  })
  @ApiNotFoundResponse({
    description: 'No subprofile with that id, or no such co-owner.',
  })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  async removeMember(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('slug') slug: string,
  ): Promise<{ ok: true }> {
    await this.subprofilesService.removeMember(user.userId, id, slug);
    return { ok: true };
  }

  @Post(':id/invites')
  @UseGuards(NotRestrictedGuard)
  @Throttle({ default: { limit: 20, ttl: seconds(60) } })
  @ApiOperation({ summary: 'Invite a member to co-own a subprofile' })
  @ApiCreatedResponse({ description: 'The newly created pending invite.' })
  @ApiForbiddenResponse({ description: 'You are not a co-owner.' })
  @ApiNotFoundResponse({
    description: 'No subprofile with that id, or no such member.',
  })
  @ApiBadRequestResponse({
    description:
      'You cannot invite yourself/a blocked member, or the persona is at its co-owner cap.',
  })
  @ApiConflictResponse({
    description:
      'They already co-own this persona or already have a pending invite.',
  })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  inviteCoOwner(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: InviteCollaboratorDTO,
  ) {
    return this.subprofileInvitesService.invite(user.userId, id, dto.slug);
  }

  @Get(':id/invites')
  @ApiOperation({ summary: 'List a subprofile’s pending co-owner invites' })
  @ApiOkResponse({ description: 'The pending co-owner invites.' })
  @ApiForbiddenResponse({ description: 'You are not a co-owner.' })
  @ApiNotFoundResponse({ description: 'No subprofile with that id.' })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  listInvites(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.subprofileInvitesService.listInvites(user.userId, id);
  }

  @Delete(':id/invites/:inviteId')
  @ApiOperation({ summary: 'Revoke a pending co-owner invite' })
  @ApiOkResponse({ description: '`{ ok: true }` once revoked.' })
  @ApiForbiddenResponse({ description: 'You are not a co-owner.' })
  @ApiNotFoundResponse({ description: 'No subprofile or invite with that id.' })
  @ApiConflictResponse({ description: 'That invite is no longer pending.' })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  async revokeInvite(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('inviteId', ParseUUIDPipe) inviteId: string,
  ): Promise<{ ok: true }> {
    await this.subprofileInvitesService.revoke(user.userId, id, inviteId);
    return { ok: true };
  }

  // --- endorsements — sit below every literal route above; ':id' captures
  //     anything not already matched, so these must stay last. -------------

  @Throttle({ default: { limit: 20, ttl: seconds(60) } })
  @Post(':id/endorse')
  @UseGuards(NotRestrictedGuard)
  @ApiOperation({ summary: 'Endorse a subprofile (optionally with a note)' })
  @ApiCreatedResponse({ description: 'The updated endorsement standing.' })
  @ApiBadRequestResponse({
    description: 'You cannot endorse your own persona.',
  })
  @ApiNotFoundResponse({ description: 'No subprofile with that id.' })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  endorse(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: EndorseDTO,
  ) {
    return this.subprofilesService.endorse(user.userId, id, dto.note);
  }

  @Delete(':id/endorse')
  @ApiOperation({ summary: 'Withdraw your endorsement of a subprofile' })
  @ApiOkResponse({ description: 'The updated endorsement standing.' })
  @ApiNotFoundResponse({ description: 'No subprofile with that id.' })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  withdrawEndorsement(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.subprofilesService.withdrawEndorsement(user.userId, id);
  }

  @Get(':id/endorsements')
  @ApiOperation({ summary: 'List a subprofile’s endorsers' })
  @ApiOkResponse({ description: 'The endorsers of the subprofile.' })
  @ApiNotFoundResponse({ description: 'No subprofile with that id.' })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  listEndorsers(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: ListAudienceQuery,
  ) {
    return this.subprofilesService.listEndorsers(
      user.userId,
      id,
      query.page,
      query.limit,
    );
  }

  // The literal two-segment 'endorsement/mine' tail never collides with the
  // ':id/endorse' / ':id/endorsements' routes above (distinct path shapes) —
  // it backs the endorse-with-note modal's lazy prefill when it opens in edit
  // mode, returning ONLY the current viewer's own standing + note.
  @Get(':id/endorsement/mine')
  @ApiOperation({
    summary: 'Get the current member’s own endorsement of a subprofile',
  })
  @ApiOkResponse({
    description:
      'The viewer’s endorsement standing: `{ viewerEndorsed: boolean; note: string | null }`.',
  })
  @ApiNotFoundResponse({ description: 'No subprofile with that id.' })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  getMyEndorsement(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.subprofilesService.getViewerEndorsement(user.userId, id);
  }

  // --- followers — sit after the endorsement routes, before the class ends;
  //     same reason those do: ':id' above must not shadow these literals. ---

  @Throttle({ default: { limit: 20, ttl: seconds(60) } })
  @Post(':id/follow')
  @ApiOperation({ summary: 'Follow a subprofile' })
  @ApiCreatedResponse({ description: 'The updated follow standing.' })
  @ApiBadRequestResponse({ description: 'You cannot follow your own persona.' })
  @ApiNotFoundResponse({ description: 'No subprofile with that id.' })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  follow(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.subprofilesService.follow(user.userId, id);
  }

  @Delete(':id/follow')
  @ApiOperation({ summary: 'Unfollow a subprofile' })
  @ApiOkResponse({ description: 'The updated follow standing.' })
  @ApiNotFoundResponse({ description: 'No subprofile with that id.' })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  unfollow(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.subprofilesService.unfollow(user.userId, id);
  }

  // Owner-only: lists WHO follows a persona. Following is anonymous to the
  // public (count only), so this 403s every non-co-owner — identities are
  // never exposed to non-owners. The literal ':id/followers' tail sits below
  // the bare ':id' routes for the same reason the endorsement/follow routes do.
  @Get(':id/followers')
  @ApiOperation({ summary: 'List a subprofile’s followers (co-owners only)' })
  @ApiOkResponse({ description: 'The followers of the subprofile.' })
  @ApiForbiddenResponse({ description: 'Not a co-owner of the subprofile.' })
  @ApiNotFoundResponse({ description: 'No subprofile with that id.' })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  listFollowers(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: ListAudienceQuery,
  ) {
    return this.subprofilesService.listFollowers(
      user.userId,
      id,
      query.page,
      query.limit,
    );
  }
}

// The `GET /profiles/:slug/subprofiles` route belongs to the subprofiles
// domain but is mounted under `profiles` (it lists a member's linked+published
// personas). Declared as a separate controller in this file, mirroring how
// `profiles.controller.ts` co-locates `MembersController`.
@ApiTags('Subprofiles')
@ApiCookieAuth()
@UseGuards(ActiveMemberGuard)
@Controller('profiles')
export class ProfileSubprofilesController {
  constructor(private readonly subprofilesService: SubprofilesService) {}

  @Get(':slug/subprofiles')
  @ApiOperation({ summary: 'List a member’s linked, published subprofiles' })
  @ApiOkResponse({ description: 'The member’s public subprofiles.' })
  @ApiNotFoundResponse({ description: 'No member with that slug.' })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  listForProfile(
    @CurrentUser() user: CurrentUserData,
    @Param('slug') slug: string,
  ) {
    return this.subprofilesService.listForProfile(slug, user.userId, user.role);
  }

  // Single linked+published persona nested under a member's profile, by its
  // per-owner slug: the nested-linked counterpart to `SubprofilesController
  // .getByHandle` (design plan Phase 1b Task 1: a single fetch is what lets
  // this one persona carry its own `restrictedState` signal, which the bulk
  // list above cannot). Members only, like the rest of this controller (the
  // class-level `ActiveMemberGuard`): only a linked persona answers here, a
  // linked persona names its owner, and member profiles and member images
  // are members only. A signed-out caller gets the global guard's 401.
  @Throttle({ default: { limit: 30, ttl: seconds(60) } })
  @Get(':slug/subprofiles/:subslug')
  @ApiOperation({
    summary:
      'Get one linked subprofile nested under a member’s profile (public view)',
  })
  @ApiOkResponse({ description: 'The subprofile’s public view.' })
  @ApiForbiddenResponse({
    description:
      'Restricted — response body is `{ restrictedState: "private" | "members_only" | "removed" }`.',
  })
  @ApiNotFoundResponse({
    description:
      'No such member/persona, or an unpublished draft viewed by a non-owner. When the member slug is one its owner renamed away from and the reclaim cooldown is still running, the body carries code PROFILE_MOVED and the current slug to redirect to. When the persona was handed to a new creator after its creator left it, the body carries code PERSONA_REHOMED with the current ownerSlug and slug to redirect to.',
  })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  getBySlug(
    @CurrentUser() user: CurrentUserData,
    @Param('slug') slug: string,
    @Param('subslug') subslug: string,
  ) {
    return this.subprofilesService.getBySlugForProfile(slug, subslug, user);
  }
}
