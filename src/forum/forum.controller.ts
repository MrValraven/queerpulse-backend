import {
  Body,
  Controller,
  Delete,
  Get,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  CurrentUser,
  CurrentUserData,
} from '../auth/decorators/current-user.decorator';
import { ActiveMemberGuard } from '../auth/guards/active-member.guard';
import { NotRestrictedGuard } from '../auth/guards/not-restricted.guard';
import { Feature } from '../common/feature.decorator';
import { CreateThreadDto } from './dto/create-thread.dto';
import { LockThreadDto } from './dto/lock-thread.dto';
import { ListPostsQuery } from './dto/list-posts.query';
import { ListThreadsQuery } from './dto/list-threads.query';
import { MarkThreadReadDto } from './dto/mark-thread-read.dto';
import { ReplyThreadDto } from './dto/reply-thread.dto';
import { SetAcceptedPostDto } from './dto/set-accepted-post.dto';
import { UpdateForumPostDto } from './dto/update-post.dto';
import { UpdateThreadDto } from './dto/update-thread.dto';
import { EndFundingAskDto } from './dto/end-funding-ask.dto';
import { VotePollDto } from './dto/vote-poll.dto';
import { VotePostDto } from './dto/vote-post.dto';
import { ForumPollsService } from './forum-polls.service';
import { ForumPostsService } from './forum-posts.service';
import {
  FundingLookupResult,
  ForumThreadsService,
  isModeratorRole,
} from './forum-threads.service';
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
import { Throttle, seconds } from '@nestjs/throttler';
import { Response } from 'express';
import { FundingLookupQuery } from './dto/funding-lookup.query';
import { CursorPage } from '../common/cursor-pagination';
import { isFundingCategory } from './forum-funding';
import { ForumFundingFacets } from './forum-funding-facets';
import { ForumThreadResponse } from './forum-response';

@Feature('forum')
@ApiTags('Forum')
@ApiCookieAuth('access_token')
@ApiUnauthorizedResponse({
  description: 'Not authenticated as an active member.',
})
@Controller('forum')
@UseGuards(ActiveMemberGuard)
export class ForumController {
  constructor(
    private readonly threadsService: ForumThreadsService,
    private readonly postsService: ForumPostsService,
    private readonly pollsService: ForumPollsService,
  ) {}

  @Get('threads')
  @ApiOperation({ summary: 'List forum threads (cursor-paginated)' })
  @ApiOkResponse({
    description:
      'A page of forum threads. The first page of `category=funding` also carries `fundingFacets`, how many threads each view, eligibility and scope chip would list.',
  })
  async listThreads(
    @CurrentUser() user: CurrentUserData,
    @Query() query: ListThreadsQuery,
  ): Promise<
    CursorPage<ForumThreadResponse> & { fundingFacets?: ForumFundingFacets }
  > {
    const viewerIsModerator = isModeratorRole(user.role);
    const fundingFilter = {
      view: query.fundingView,
      eligibility: query.eligibility,
      scope: query.scope,
    };
    // The chips sit above the list, so their counts ride on the first page
    // only: a "Load more" page answers the same question again for nothing.
    const shouldCountFundingFacets =
      !!query.category && isFundingCategory(query.category) && !query.cursor;
    const [page, fundingFacets] = await Promise.all([
      this.threadsService.list(
        user.userId,
        query.category,
        query.cursor,
        query.limit,
        query.sort,
        query.tag,
        query.q,
        viewerIsModerator,
        fundingFilter,
      ),
      shouldCountFundingFacets
        ? this.threadsService.fundingFacets(
            user.userId,
            query.q,
            query.tag,
            query.sort,
            viewerIsModerator,
            fundingFilter,
          )
        : undefined,
    ]);
    return fundingFacets ? { ...page, fundingFacets } : page;
  }

  // Declared BEFORE `threads/:slug` so Express doesn't route `counts` as a slug.
  // Fetched on every ForumPage load regardless of filter (see
  // `useForumPageState`/`useForumCounts`), so `hasPosted` piggybacks on this
  // existing round-trip rather than costing the frontend a dedicated request —
  // it's what gates the truthful "you haven't posted yet" first-post prompt.
  @Get('threads/counts')
  @ApiOperation({
    summary:
      'Per-category thread counts (block-filtered) plus whether the caller has ever posted',
  })
  @ApiOkResponse({
    description:
      'An `all` total plus a count per category, and a `hasPosted` flag.',
  })
  async threadCounts(
    @CurrentUser() user: CurrentUserData,
    @Query() query: ListThreadsQuery,
  ) {
    // `hasPosted` is nested (not spread into the per-category counts) so it
    // stays a plain `boolean`, not a value that has to share a type with the
    // `Record<string, number>` category tally — the frontend contract keeps
    // both shapes distinct instead of widening one to accommodate the other.
    const [counts, hasPosted] = await Promise.all([
      // The moderator flag rides through so the badges count exactly the
      // threads this viewer's list can draw: staff still see withdrawn threads
      // (PRD-160), everyone else does not, and a badge that disagrees with the
      // list promises a row that never arrives.
      this.threadsService.counts(
        user.userId,
        query.q,
        query.tag,
        isModeratorRole(user.role),
      ),
      this.postsService.hasEverPosted(user.userId),
    ]);
    return { counts, hasPosted };
  }

  // Declared BEFORE `threads/:slug` so Express doesn't route `pinned` as a
  // slug (same reason as `threads/counts` above).
  @Get('threads/pinned')
  @ApiOperation({
    summary: 'List pinned threads (small, unpaginated sticky bucket)',
  })
  @ApiOkResponse({ description: 'Pinned threads, most-recently-pinned first.' })
  pinnedThreads(
    @CurrentUser() user: CurrentUserData,
    @Query() query: ListThreadsQuery,
  ) {
    return this.threadsService.listPinned(
      user.userId,
      query.category,
      isModeratorRole(user.role),
    );
  }

  // Funding & Grants: the composer's duplicate check, run when the link field
  // loses focus. Member-only like every route here, and rate limited by the
  // global throttler like the other member reads.
  @Get('funding/lookup')
  @ApiOperation({
    summary: 'Find an open call already posted with the same link',
  })
  @ApiOkResponse({
    description:
      '`{ slug, title, deadline }` of the newest visible open call with this link.',
  })
  @ApiNoContentResponse({
    description: 'No visible open call uses this link, or it is not https.',
  })
  async lookupFundingLink(
    @CurrentUser() user: CurrentUserData,
    @Query() query: FundingLookupQuery,
    @Res({ passthrough: true }) response: Response,
  ): Promise<FundingLookupResult | undefined> {
    const match = await this.threadsService.findOpenCallByLink(
      user.userId,
      query.link,
    );
    if (!match) {
      response.status(HttpStatus.NO_CONTENT);
      return undefined;
    }
    return match;
  }

  @Get('threads/:slug')
  @ApiOperation({ summary: 'Get a single forum thread by slug' })
  @ApiOkResponse({ description: 'The forum thread.' })
  @ApiNotFoundResponse({ description: 'Thread not found.' })
  getThread(@CurrentUser() user: CurrentUserData, @Param('slug') slug: string) {
    return this.threadsService.getBySlug(
      slug,
      user.userId,
      isModeratorRole(user.role),
    );
  }

  @Get('threads/:slug/posts')
  @ApiOperation({
    summary:
      'List posts in a thread (cursor-paginated; ?sort=oldest|newest|top)',
  })
  @ApiOkResponse({
    description:
      'The opening post plus a page of replies, with `opAvailable` saying ' +
      'whether the opening post is readable by this viewer.',
  })
  @ApiNotFoundResponse({ description: 'Thread not found.' })
  listPosts(
    @CurrentUser() user: CurrentUserData,
    @Param('slug') slug: string,
    @Query() query: ListPostsQuery,
  ) {
    return this.postsService.listPosts(
      slug,
      user,
      query.cursor,
      query.limit,
      query.sort,
    );
  }

  @Post('threads')
  @UseGuards(NotRestrictedGuard)
  @Throttle({ default: { limit: 20, ttl: seconds(60) } })
  @ApiOperation({ summary: 'Create a new thread with its opening post' })
  @ApiCreatedResponse({ description: 'The created thread.' })
  @ApiConflictResponse({
    description: 'Could not allocate a unique thread slug.',
  })
  @ApiForbiddenResponse({
    description: 'A moderation restriction is currently in effect.',
  })
  createThread(
    @CurrentUser() user: CurrentUserData,
    @Body() dto: CreateThreadDto,
  ) {
    return this.threadsService.create(
      user.userId,
      dto,
      isModeratorRole(user.role),
      user.role === 'admin',
    );
  }

  @Post('threads/:slug/posts')
  @UseGuards(NotRestrictedGuard)
  @Throttle({ default: { limit: 20, ttl: seconds(60) } })
  @ApiOperation({
    summary: 'Reply to a thread (optionally nested under a post)',
  })
  @ApiCreatedResponse({ description: 'The created reply post.' })
  @ApiForbiddenResponse({
    description:
      'The thread is locked, or a moderation restriction is currently in effect.',
  })
  @ApiBadRequestResponse({
    description:
      'Parent post is in another thread, or is a deleted post you cannot reply to.',
  })
  @ApiNotFoundResponse({ description: 'Thread or parent post not found.' })
  reply(
    @CurrentUser() user: CurrentUserData,
    @Param('slug') slug: string,
    @Body() dto: ReplyThreadDto,
  ) {
    return this.postsService.reply(
      slug,
      user,
      dto.body,
      dto.parentPostId,
      dto.image,
      dto.photos,
    );
  }

  // Declared with the other `threads/:slug` routes. A ballot rather than a
  // toggle: the body carries the caller's COMPLETE selection and replaces
  // whatever they had picked before, so sending the same array twice changes
  // nothing (see `VotePollDto`). Throttled like the post-vote route.
  @Post('threads/:slug/poll/vote')
  @Throttle({ default: { limit: 20, ttl: seconds(60) } })
  @ApiOperation({
    summary:
      "Cast a ballot on this thread's poll; re-voting replaces the previous selection",
  })
  @ApiCreatedResponse({
    description:
      'The poll, with the counts now released to this caller because they have voted.',
  })
  @ApiBadRequestResponse({
    description:
      'A single-choice poll was sent more than one option, or no option was sent at all.',
  })
  @ApiForbiddenResponse({
    description:
      'The poll has closed, or the thread belongs to a community you are not on the roster of.',
  })
  @ApiNotFoundResponse({
    description:
      'Thread not found, the thread carries no poll, or an option id is not on this poll.',
  })
  votePoll(
    @CurrentUser() user: CurrentUserData,
    @Param('slug') slug: string,
    @Body() dto: VotePollDto,
  ) {
    return this.pollsService.vote(slug, user, dto.optionIds);
  }

  @Post('posts/:id/vote')
  @Throttle({ default: { limit: 20, ttl: seconds(60) } })
  @ApiOperation({ summary: 'Cast or clear an upvote on a post (idempotent)' })
  @ApiCreatedResponse({
    description: 'Updated vote count and the caller vote.',
  })
  @ApiBadRequestResponse({ description: 'Malformed post id.' })
  @ApiForbiddenResponse({ description: 'You cannot upvote your own post.' })
  @ApiNotFoundResponse({
    description:
      'Post not found, deleted, taken down, in a withdrawn thread, in a ' +
      'private community you are not a member of, or by someone a block ' +
      'stands between.',
  })
  vote(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: VotePostDto,
  ) {
    return this.postsService.vote(id, user.userId, dto.value);
  }

  @Patch('posts/:id')
  @UseGuards(NotRestrictedGuard)
  @ApiOperation({
    summary: 'Edit a post body and/or its photos (author only)',
  })
  @ApiOkResponse({ description: 'The updated post.' })
  @ApiForbiddenResponse({ description: 'Only the author can edit this post.' })
  @ApiBadRequestResponse({ description: 'Malformed post id.' })
  @ApiNotFoundResponse({ description: 'Post not found or already deleted.' })
  updatePost(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateForumPostDto,
  ) {
    return this.postsService.updatePostBody(
      id,
      user,
      dto.body,
      dto.image,
      dto.photos,
    );
  }

  @Delete('posts/:id')
  @ApiOperation({ summary: 'Soft-delete (tombstone) a post; author or staff' })
  @ApiOkResponse({ description: 'The tombstoned post.' })
  @ApiForbiddenResponse({
    description: 'Only the author or a moderator can delete this post.',
  })
  @ApiConflictResponse({
    description: "The post's community is archived (`COMMUNITY_ARCHIVED`).",
  })
  @ApiBadRequestResponse({ description: 'Malformed post id.' })
  @ApiNotFoundResponse({ description: 'Post not found.' })
  deletePost(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.postsService.tombstonePost(id, user);
  }

  @Post('posts/:id/restore')
  @ApiOperation({
    summary: 'Restore a tombstoned post; whoever deleted it, or staff',
  })
  @ApiCreatedResponse({ description: 'The restored post.' })
  @ApiForbiddenResponse({
    description:
      'Only the author or a moderator can restore this post, AND only the ' +
      "actor who set the tombstone may clear it — a moderator's takedown " +
      'needs a moderator to lift.',
  })
  @ApiBadRequestResponse({ description: 'Malformed post id.' })
  @ApiNotFoundResponse({ description: 'Post not found.' })
  restorePost(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.postsService.restorePost(id, user);
  }

  @Get('posts/:id/history')
  @ApiOperation({ summary: 'List a post edit history; author or staff' })
  @ApiOkResponse({ description: 'The revisions, newest first.' })
  @ApiForbiddenResponse({
    description: 'Only the author or a moderator can view this history.',
  })
  @ApiBadRequestResponse({ description: 'Malformed post id.' })
  @ApiNotFoundResponse({ description: 'Post not found.' })
  postHistory(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.postsService.listHistory(id, user);
  }

  @Patch('threads/:slug')
  @UseGuards(NotRestrictedGuard)
  @ApiOperation({
    summary:
      'Edit a thread title (author only), its tags (author or moderator), ' +
      'and/or its category (author within 24 hours, or moderator)',
  })
  @ApiOkResponse({ description: 'The updated thread.' })
  @ApiForbiddenResponse({
    description:
      'Only the author can edit the title; only the author or a moderator can ' +
      'edit the tags; the category can be moved by the author within the ' +
      "thread's first 24 hours, or by a moderator at any time.",
  })
  @ApiBadRequestResponse({
    description:
      'No title, tags, category or funding were sent, or the funding details failed validation (coded `funding_*` errors).',
  })
  @ApiNotFoundResponse({ description: 'Thread not found.' })
  updateThread(
    @CurrentUser() user: CurrentUserData,
    @Param('slug') slug: string,
    @Body() dto: UpdateThreadDto,
  ) {
    return this.threadsService.updateThread(
      slug,
      user,
      dto.title,
      dto.tags,
      dto.category,
      dto.funding,
    );
  }

  // Funding & Grants: the author's own "goal reached" or "closed". Declared
  // with the other `threads/:slug` routes.
  @Post('threads/:slug/funding/end')
  @UseGuards(NotRestrictedGuard)
  @Throttle({ default: { limit: 20, ttl: seconds(60) } })
  @ApiOperation({
    summary: 'Mark your own fundraiser as ended (goal reached, or closed)',
  })
  @ApiCreatedResponse({
    description: "The thread, with `funding.askState` now 'ended'.",
  })
  @ApiForbiddenResponse({
    description: 'Only the author can end this fundraiser.',
  })
  @ApiNotFoundResponse({
    description: 'Thread not found, or it is not a fundraiser.',
  })
  endFundingAsk(
    @CurrentUser() user: CurrentUserData,
    @Param('slug') slug: string,
    @Body() dto: EndFundingAskDto,
  ) {
    return this.threadsService.endFundingAsk(slug, user, dto.reason);
  }

  // Declared alongside the other `threads/:slug` routes. Distinct from
  // `DELETE /forum/posts/:id`, which tombstones ONE post: that used to be the
  // only delete the forum had, so deleting your opening post blanked its body
  // and left the thread, its title and its link standing on /forum and in every
  // member's feed (PRD-160). This withdraws the thread itself.
  @Delete('threads/:slug')
  @ApiOperation({
    summary:
      'Withdraw a whole thread (soft delete); its author or platform staff',
  })
  @ApiOkResponse({ description: 'The withdrawn thread.' })
  @ApiForbiddenResponse({
    description: 'Only the author or a moderator can delete this thread.',
  })
  @ApiConflictResponse({
    description:
      "The thread's community is archived (`COMMUNITY_ARCHIVED`). Its author can still cancel a scheduled thread the archive holds.",
  })
  @ApiNotFoundResponse({ description: 'Thread not found.' })
  deleteThread(
    @CurrentUser() user: CurrentUserData,
    @Param('slug') slug: string,
  ) {
    return this.threadsService.deleteThread(slug, user);
  }

  @Post('threads/:slug/accepted-answer')
  @ApiOperation({
    summary:
      "Mark a reply as this thread's accepted answer, or clear the mark (thread author or moderator)",
  })
  @ApiCreatedResponse({ description: 'The updated thread.' })
  @ApiForbiddenResponse({
    description:
      'Only the thread author or a moderator can accept an answer here.',
  })
  @ApiBadRequestResponse({
    description:
      'The post is the opening post, or is deleted, so it cannot be the answer.',
  })
  @ApiNotFoundResponse({ description: 'Thread or post not found.' })
  setAcceptedAnswer(
    @CurrentUser() user: CurrentUserData,
    @Param('slug') slug: string,
    @Body() dto: SetAcceptedPostDto,
  ) {
    return this.threadsService.setAcceptedPost(slug, user, dto.postId);
  }

  @Post('threads/:slug/follow')
  @ApiOperation({ summary: 'Follow this thread (notify me about new replies)' })
  @ApiCreatedResponse({ description: 'The updated thread.' })
  @ApiNotFoundResponse({ description: 'Thread not found.' })
  followThread(
    @CurrentUser() user: CurrentUserData,
    @Param('slug') slug: string,
  ) {
    return this.threadsService.setSubscribed(slug, user, true);
  }

  @Post('threads/:slug/unfollow')
  @ApiOperation({ summary: 'Stop following this thread' })
  @ApiCreatedResponse({ description: 'The updated thread.' })
  @ApiNotFoundResponse({ description: 'Thread not found.' })
  unfollowThread(
    @CurrentUser() user: CurrentUserData,
    @Param('slug') slug: string,
  ) {
    return this.threadsService.setSubscribed(slug, user, false);
  }

  // Declared with the other `threads/:slug` routes. Distinct from
  // `POST /forum/threads/:slug/follow`, deliberately: following asks to be
  // notified about a thread, this only records that the member has seen it as
  // it stands (C7/PRD-170). Opening a thread must never sign anybody up for a
  // notification per reply, so the two stay separate routes writing separate
  // fields of the same row.
  //
  // The body is optional (PRD-409): `upTo` names the newest reply the member
  // had on screen, and an empty body keeps the old "read up to now" meaning.
  // `dto?.upTo` guards a request that arrives with no body at all.
  @Post('threads/:slug/read')
  @ApiOperation({
    summary:
      'Mark this thread read up to a timestamp, or up to now (does NOT follow it; clears the unread badge)',
  })
  @ApiCreatedResponse({ description: 'Acknowledgement.' })
  @ApiBadRequestResponse({ description: 'upTo is not an ISO-8601 timestamp.' })
  @ApiNotFoundResponse({ description: 'Thread not found.' })
  markThreadRead(
    @CurrentUser() user: CurrentUserData,
    @Param('slug') slug: string,
    @Body() dto?: MarkThreadReadDto,
  ) {
    return this.threadsService.markRead(slug, user, dto?.upTo);
  }

  // Either half of the byline can take the co-author credit off (PRD-408): the
  // credited member withdrawing a credit they never agreed to, or the author
  // retracting it. Anyone else gets the same 404 as a missing thread. No
  // `NotRestrictedGuard`: removing your own name from somebody else's post is
  // a way of saying less, which a restricted member may always do.
  @Delete('threads/:slug/co-author')
  @ApiOperation({
    summary:
      "Remove the co-author credit from a thread (the co-author or the thread's author)",
  })
  @ApiOkResponse({ description: 'The updated thread.' })
  @ApiConflictResponse({
    description:
      "The thread's author cannot retract the credit while its community is archived (`COMMUNITY_ARCHIVED`). The co-author can still remove their own name.",
  })
  @ApiNotFoundResponse({
    description:
      'Thread not found, or the caller is neither its author nor its co-author.',
  })
  removeCoAuthor(
    @CurrentUser() user: CurrentUserData,
    @Param('slug') slug: string,
  ) {
    return this.threadsService.removeCoAuthor(slug, user);
  }

  @Post('threads/:slug/lock')
  @ApiOperation({
    summary: 'Lock a thread (moderator only), with an optional reason note',
  })
  @ApiCreatedResponse({ description: 'The updated (locked) thread.' })
  @ApiForbiddenResponse({
    description: 'Only a moderator can lock threads.',
  })
  @ApiConflictResponse({
    description: "The thread's community is archived (`COMMUNITY_ARCHIVED`).",
  })
  @ApiNotFoundResponse({ description: 'Thread not found.' })
  lockThread(
    @CurrentUser() user: CurrentUserData,
    @Param('slug') slug: string,
    @Body() dto: LockThreadDto,
  ) {
    return this.threadsService.setLocked(slug, user, true, dto.reason);
  }

  @Post('threads/:slug/unlock')
  @ApiOperation({ summary: 'Unlock a thread (moderator only)' })
  @ApiCreatedResponse({ description: 'The updated (unlocked) thread.' })
  @ApiForbiddenResponse({
    description: 'Only a moderator can unlock threads.',
  })
  @ApiConflictResponse({
    description: "The thread's community is archived (`COMMUNITY_ARCHIVED`).",
  })
  @ApiNotFoundResponse({ description: 'Thread not found.' })
  unlockThread(
    @CurrentUser() user: CurrentUserData,
    @Param('slug') slug: string,
  ) {
    return this.threadsService.setLocked(slug, user, false);
  }

  @Post('threads/:slug/pin')
  @ApiOperation({ summary: 'Pin a thread (moderator only)' })
  @ApiCreatedResponse({ description: 'The updated (pinned) thread.' })
  @ApiForbiddenResponse({
    description: 'Only a moderator can pin threads.',
  })
  @ApiConflictResponse({
    description:
      "The pinned-thread cap has already been reached, or the thread's community is archived (`COMMUNITY_ARCHIVED`).",
  })
  @ApiNotFoundResponse({ description: 'Thread not found.' })
  pinThread(@CurrentUser() user: CurrentUserData, @Param('slug') slug: string) {
    return this.threadsService.setPinned(slug, user, true);
  }

  @Post('threads/:slug/unpin')
  @ApiOperation({ summary: 'Unpin a thread (moderator only)' })
  @ApiCreatedResponse({ description: 'The updated (unpinned) thread.' })
  @ApiForbiddenResponse({ description: 'Only a moderator can pin threads.' })
  @ApiNotFoundResponse({ description: 'Thread not found.' })
  unpinThread(
    @CurrentUser() user: CurrentUserData,
    @Param('slug') slug: string,
  ) {
    return this.threadsService.setPinned(slug, user, false);
  }
}
