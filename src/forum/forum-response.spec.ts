import {
  resetImageUrlBaseForTesting,
  setImageUrlBase,
} from '../common/image-url';
import { MemberRef } from '../common/member-ref';
import { ForumPostPhoto } from './entities/forum-post-photo.entity';
import { ForumPost } from './entities/forum-post.entity';
import { ForumThread } from './entities/forum-thread.entity';
import { ForumThreadFunding } from './entities/forum-thread-funding.entity';
import {
  hostOfStoredLink,
  toAuthorSummary,
  toForumPostResponse,
  toForumThreadResponse,
  toPostPhotoViews,
} from './forum-response';
import { isThreadPublished } from './forum-threads.service';

// A COMPLETE default typed as `ForumPost` itself, so TS rejects it outright
// if it ever omits a field the entity declares — spreading `Partial<ForumPost>`
// overrides directly over an incomplete literal instead would silently widen
// any field the literal omitted (e.g. `deletedById`) to `X | undefined`,
// which fails assignability against the entity's `X | null` column type.
const forumPostDefaults: ForumPost = {
  id: 'post-1',
  threadId: 'thread-1',
  parentPostId: null,
  authorId: 'author-1',
  body: 'hello',
  image: null,
  voteCount: 0,
  isOp: false,
  createdAt: new Date('2026-07-23T10:00:00Z'),
  editedAt: null,
  deletedAt: null,
  deletedById: null,
};

function makePost(overrides: Partial<ForumPost> = {}): ForumPost {
  return { ...forumPostDefaults, ...overrides };
}

// Same "complete default, typed as the entity" rule as `forumPostDefaults`
// above, for the same reason: a field the literal omits would widen to
// `X | undefined` and stop being assignable to the entity's `X | null`.
const forumThreadDefaults: ForumThread = {
  id: 'thread-1',
  slug: 'hello',
  title: 'Hello',
  authorId: 'author-1',
  category: 'general',
  communityId: null,
  isPinned: false,
  pinnedAt: null,
  isLocked: false,
  lockReason: null,
  isOfficial: false,
  acceptedPostId: null,
  kind: null,
  contentWarnings: [],
  isAnonymous: false,
  coAuthorId: null,
  // Mirrors `createdAt`: `AddForumRichComposer1817300000000` backfills
  // `published_at` from `created_at`, so a live fixture is a published one.
  publishedAt: new Date('2026-07-23T10:00:00Z'),
  reviewState: null,
  fannedOutAt: new Date('2026-07-23T10:00:00Z'),
  crossPosted: false,
  neighbourhood: null,
  closesAt: null,
  language: null,
  tags: [],
  opVoteCount: 0,
  replyCount: 0,
  lastActivityAt: new Date('2026-07-23T10:00:00Z'),
  createdAt: new Date('2026-07-23T10:00:00Z'),
  deletedAt: null,
  deletedById: null,
};

function makeThread(overrides: Partial<ForumThread> = {}): ForumThread {
  return { ...forumThreadDefaults, ...overrides };
}

describe('toForumPostResponse permission flags', () => {
  const staff = { userId: 'mod-1', isModerator: true };
  const author = { userId: 'author-1', isModerator: false };
  const stranger = { userId: 'other-1', isModerator: false };

  it('author can edit + delete their own live post', () => {
    const dto = toForumPostResponse(makePost(), null, 0, author);
    expect(dto.canEdit).toBe(true);
    expect(dto.canDelete).toBe(true);
    expect(dto.canRestore).toBe(false);
  });

  it('staff can delete but NOT edit another member post', () => {
    const dto = toForumPostResponse(makePost(), null, 0, staff);
    expect(dto.canEdit).toBe(false);
    expect(dto.canDelete).toBe(true);
  });

  it('stranger can do nothing', () => {
    const dto = toForumPostResponse(makePost(), null, 0, stranger);
    expect(dto.canEdit).toBe(false);
    expect(dto.canDelete).toBe(false);
  });

  it('tombstoned post hides body/author and offers restore to staff', () => {
    const dto = toForumPostResponse(
      makePost({ deletedAt: new Date() }),
      {
        slug: 'a',
        firstName: 'A',
        lastName: 'B',
        pronouns: null,
        avatarUrl: null,
      },
      0,
      staff,
    );
    expect(dto.deleted).toBe(true);
    expect(dto.body).toBe('');
    expect(dto.author.displayName).toBe('');
    expect(dto.canRestore).toBe(true);
    expect(dto.canDelete).toBe(false);
  });

  it('canViewHistory only once edited, for author/staff', () => {
    const edited = makePost({ editedAt: new Date() });
    expect(toForumPostResponse(edited, null, 0, author).canViewHistory).toBe(
      true,
    );
    expect(toForumPostResponse(edited, null, 0, stranger).canViewHistory).toBe(
      false,
    );
    expect(
      toForumPostResponse(makePost(), null, 0, author).canViewHistory,
    ).toBe(false);
  });
});

describe('toForumThreadResponse official author', () => {
  const author = { userId: 'author-1', isModerator: false };
  const realAuthor = {
    slug: 'ava',
    firstName: 'Ava',
    lastName: 'Lee',
    avatarUrl: null,
  } as never;

  it('swaps the displayed author for "QueerPulse Official" when isOfficial is set', () => {
    const dto = toForumThreadResponse(
      makeThread({ isOfficial: true }),
      realAuthor,
      author,
    );
    expect(dto.author).toEqual({
      handle: 'queerpulse',
      displayName: 'QueerPulse',
      avatarUrl: null,
      official: true,
    });
  });

  it('shows the real author when isOfficial is false', () => {
    const dto = toForumThreadResponse(
      makeThread({ isOfficial: false }),
      realAuthor,
      author,
    );
    expect(dto.author).toEqual({
      handle: 'ava',
      displayName: 'Ava Lee',
      avatarUrl: null,
    });
  });
});

describe('toForumThreadResponse OP card flags', () => {
  const author = { userId: 'author-1', isModerator: false };
  const moderator = { userId: 'mod-1', isModerator: true };
  const stranger = { userId: 'other-1', isModerator: false };

  it('author of a live OP can delete, not lock; no restore/history', () => {
    const dto = toForumThreadResponse(
      makeThread(),
      null,
      author,
      makePost({ authorId: 'author-1' }),
    );
    expect(dto.canDelete).toBe(true);
    expect(dto.canRestore).toBe(false);
    expect(dto.canViewHistory).toBe(false);
    expect(dto.canLock).toBe(false);
    expect(dto.canPin).toBe(false);
  });

  it('moderator can delete + lock + pin another member OP', () => {
    const dto = toForumThreadResponse(
      makeThread(),
      null,
      moderator,
      makePost({ authorId: 'author-1' }),
    );
    expect(dto.canDelete).toBe(true);
    expect(dto.canLock).toBe(true);
    expect(dto.canPin).toBe(true);
  });

  it('stranger can do nothing', () => {
    const dto = toForumThreadResponse(
      makeThread(),
      null,
      stranger,
      makePost({ authorId: 'author-1' }),
    );
    expect(dto.canDelete).toBe(false);
    expect(dto.canRestore).toBe(false);
    expect(dto.canViewHistory).toBe(false);
    expect(dto.canLock).toBe(false);
  });

  it('tombstoned OP offers restore (not delete) to author/moderator', () => {
    const dto = toForumThreadResponse(
      makeThread(),
      null,
      moderator,
      makePost({ deletedAt: new Date() }),
    );
    expect(dto.canRestore).toBe(true);
    expect(dto.canDelete).toBe(false);
  });

  it('edited OP exposes history to author/moderator', () => {
    const dto = toForumThreadResponse(
      makeThread(),
      null,
      author,
      makePost({ authorId: 'author-1', editedAt: new Date() }),
    );
    expect(dto.canViewHistory).toBe(true);
  });

  it('a missing OP zeroes the per-post flags but a moderator can still lock', () => {
    const dto = toForumThreadResponse(makeThread(), null, moderator, null);
    expect(dto.opPostId).toBe('');
    expect(dto.canDelete).toBe(false);
    expect(dto.canRestore).toBe(false);
    expect(dto.canViewHistory).toBe(false);
    expect(dto.canLock).toBe(true);
  });
});

// PRD-160 — the thread's own tombstone, distinct from the OP post's.
describe('toForumThreadResponse isDeleted', () => {
  const moderator = { userId: 'mod-1', isModerator: true };

  it('is false for a live thread', () => {
    expect(toForumThreadResponse(makeThread(), null, moderator).isDeleted).toBe(
      false,
    );
  });

  it('is true for a withdrawn thread', () => {
    const dto = toForumThreadResponse(
      makeThread({ deletedAt: new Date(), deletedById: 'author-1' }),
      null,
      moderator,
    );
    expect(dto.isDeleted).toBe(true);
  });
});

// PRD-167 — the thread card's taste of the opening post.
describe('toForumThreadResponse excerpt', () => {
  const author = { userId: 'author-1', isModerator: false };

  it('is null when no OP was resolved', () => {
    expect(
      toForumThreadResponse(makeThread(), null, author).excerpt,
    ).toBeNull();
  });

  it('strips markup and collapses whitespace', () => {
    const dto = toForumThreadResponse(
      makeThread(),
      null,
      author,
      makePost({ body: '<p>Where do I find\n\n  an <b>affirming</b> GP?</p>' }),
    );
    expect(dto.excerpt).toBe('Where do I find an affirming GP?');
  });

  it('truncates a long body on a word boundary and marks the cut', () => {
    const body = 'lisbon '.repeat(60).trim();
    const dto = toForumThreadResponse(
      makeThread(),
      null,
      author,
      makePost({ body }),
    );
    expect(dto.excerpt).not.toBeNull();
    const excerpt = dto.excerpt ?? '';
    expect(excerpt.endsWith('…')).toBe(true);
    // The window is the text; the ellipsis is the marker sitting on top of it.
    expect(excerpt.length).toBeLessThanOrEqual(181);
    expect(excerpt).not.toMatch(/lisbo…$/);
  });

  it('is null for a body that strips down to nothing (an image-only post)', () => {
    const dto = toForumThreadResponse(
      makeThread(),
      null,
      author,
      makePost({ body: '<p>   </p>' }),
    );
    expect(dto.excerpt).toBeNull();
  });

  it('is null for a tombstoned OP', () => {
    const dto = toForumThreadResponse(
      makeThread(),
      null,
      author,
      makePost({ body: 'still here', deletedAt: new Date() }),
    );
    expect(dto.excerpt).toBeNull();
  });

  // The reason the excerpt consults moderation at all: the thread list never
  // carried any of the body before, so a takedown had nothing to leak through.
  it('is null for an OP a moderator removed', () => {
    const dto = toForumThreadResponse(
      makeThread(),
      null,
      author,
      makePost({ body: 'taken down' }),
      0,
      false,
      { hidden: true, removed: true },
    );
    expect(dto.excerpt).toBeNull();
  });

  it('is null for an OP a moderator merely hid', () => {
    const dto = toForumThreadResponse(
      makeThread(),
      null,
      author,
      makePost({ body: 'withheld' }),
      0,
      false,
      { hidden: true, removed: false },
    );
    expect(dto.excerpt).toBeNull();
  });

  it('survives an explicitly unmoderated OP', () => {
    const dto = toForumThreadResponse(
      makeThread(),
      null,
      author,
      makePost({ body: 'visible' }),
      0,
      false,
      { hidden: false, removed: false },
    );
    expect(dto.excerpt).toBe('visible');
  });
});

// --- C5 / ENG-130: the OP is a flag, never a position ------------------------
// The thread page took the first post of page one AS the OP. When the server
// dropped the OP from that page (a muted thread author, or a moderator-hidden
// OP read by a non-moderator), the first REPLY slid into the OP card and was
// rendered as the question, wearing that replier's name and permissions, while
// vanishing from the reply list underneath.
describe('toForumPostResponse isOp', () => {
  const viewer = { userId: 'other-1', isModerator: false };

  it('is true only for the thread opening post', () => {
    expect(
      toForumPostResponse(makePost({ isOp: true }), null, 0, viewer).isOp,
    ).toBe(true);
    expect(toForumPostResponse(makePost(), null, 0, viewer).isOp).toBe(false);
  });

  it('stays true on a tombstoned opening post', () => {
    // A withdrawn OP is still the OP: the page must keep rendering it in the OP
    // slot as a tombstone rather than promoting a reply into that slot.
    const dto = toForumPostResponse(
      makePost({ isOp: true, deletedAt: new Date() }),
      null,
      0,
      viewer,
    );
    expect(dto.isOp).toBe(true);
    expect(dto.body).toBe('');
  });

  it('stays true on an opening post a moderator removed', () => {
    const dto = toForumPostResponse(makePost({ isOp: true }), null, 0, viewer, {
      hidden: false,
      removed: true,
    });
    expect(dto.isOp).toBe(true);
  });
});

// --- C7 / PRD-170: the unread badge ------------------------------------------
describe('toForumThreadResponse unreadReplyCount', () => {
  const viewer = { userId: 'viewer-1', isModerator: false };

  it('is null when the caller resolved no watermark', () => {
    // Anonymous viewer, never-opened thread, or a write echo: all the same
    // statement, "no unread information", never "nothing is new".
    expect(
      toForumThreadResponse(makeThread(), null, viewer).unreadReplyCount,
    ).toBeNull();
  });

  it('carries the resolved count through, zero included', () => {
    const opened = toForumThreadResponse(
      makeThread(),
      null,
      viewer,
      null,
      0,
      false,
      undefined,
      0,
    );
    expect(opened.unreadReplyCount).toBe(0);

    const behind = toForumThreadResponse(
      makeThread(),
      null,
      viewer,
      null,
      0,
      false,
      undefined,
      7,
    );
    expect(behind.unreadReplyCount).toBe(7);
  });
});

/**
 * Anonymity masks the BYLINE and nothing else. Every assertion here is about
 * that split: what a reader sees, what a moderator sees, and what the record
 * still says underneath both.
 */
describe('toForumThreadResponse anonymous byline', () => {
  const author = { userId: 'author-1', isModerator: false };
  const moderator = { userId: 'mod-1', isModerator: true };
  const stranger = { userId: 'other-1', isModerator: false };
  const realAuthor: MemberRef = {
    slug: 'ava',
    firstName: 'Ava',
    lastName: 'Lee',
    pronouns: null,
    avatarUrl: null,
  };
  const realCoAuthor: MemberRef = {
    slug: 'bo',
    firstName: 'Bo',
    lastName: 'Reis',
    pronouns: null,
    avatarUrl: null,
  };
  const anonymous = makeThread({ isAnonymous: true });

  it('masks the rendered author for an ordinary reader', () => {
    const dto = toForumThreadResponse(anonymous, realAuthor, stranger);

    expect(dto.author).toEqual({
      handle: '',
      displayName: 'Anonymous member',
      avatarUrl: null,
    });
    // No handle to build a profile link out of, and no `official` flag: an
    // anonymous thread is a member's, never the platform's.
    expect(dto.author.handle).toBe('');
    expect(dto.author.official).toBeUndefined();
    expect(dto.isAnonymous).toBe(true);
  });

  it('masks it for the author themselves, who is not a moderator', () => {
    // The card is the same card everybody else is reading; the author knows
    // whose it is without the byline saying so.
    expect(toForumThreadResponse(anonymous, realAuthor, author).author).toEqual(
      {
        handle: '',
        displayName: 'Anonymous member',
        avatarUrl: null,
      },
    );
  });

  it('still shows a MODERATOR the real author', () => {
    // An anonymous thread is exactly the kind that draws a report, and a report
    // that cannot reach an actor is not actionable.
    const dto = toForumThreadResponse(anonymous, realAuthor, moderator);

    expect(dto.author).toEqual({
      handle: 'ava',
      displayName: 'Ava Lee',
      avatarUrl: null,
    });
    expect(dto.isAnonymous).toBe(true);
  });

  it('leaves ownership and canEdit pointing at the real author', () => {
    // `author_id` is untouched by the mask, which is the whole contract.
    expect(toForumThreadResponse(anonymous, realAuthor, author).canEdit).toBe(
      true,
    );
    expect(toForumThreadResponse(anonymous, realAuthor, stranger).canEdit).toBe(
      false,
    );
  });

  it('lets isOfficial win when a row somehow carries both', () => {
    // The DTO makes them exclusive, but an admin can flip `isOfficial` on after
    // the fact and the database has no constraint to appeal to.
    const dto = toForumThreadResponse(
      makeThread({ isAnonymous: true, isOfficial: true }),
      realAuthor,
      stranger,
    );

    expect(dto.author).toEqual({
      handle: 'queerpulse',
      displayName: 'QueerPulse',
      avatarUrl: null,
      official: true,
    });
  });

  it('renders a co-author on an ordinary thread', () => {
    const dto = toForumThreadResponse(
      makeThread({ coAuthorId: 'user-2' }),
      realAuthor,
      stranger,
      null,
      0,
      false,
      undefined,
      null,
      realCoAuthor,
    );

    expect(dto.coAuthor).toEqual({
      handle: 'bo',
      displayName: 'Bo Reis',
      avatarUrl: null,
    });
  });

  it('drops the co-author too when the byline is masked', () => {
    // A byline is both names: an "anonymous" thread co-credited to a named
    // member is not anonymous.
    const dto = toForumThreadResponse(
      makeThread({ isAnonymous: true, coAuthorId: 'user-2' }),
      realAuthor,
      stranger,
      null,
      0,
      false,
      undefined,
      null,
      realCoAuthor,
    );

    expect(dto.coAuthor).toBeNull();
  });

  it('shows a moderator the co-author behind an anonymous byline', () => {
    const dto = toForumThreadResponse(
      makeThread({ isAnonymous: true, coAuthorId: 'user-2' }),
      realAuthor,
      moderator,
      null,
      0,
      false,
      undefined,
      null,
      realCoAuthor,
    );

    expect(dto.coAuthor?.handle).toBe('bo');
  });
});

describe('toForumPostResponse opening-post byline', () => {
  const moderator = { userId: 'mod-1', isModerator: true };
  const stranger = { userId: 'other-1', isModerator: false };
  const realAuthor: MemberRef = {
    slug: 'ava',
    firstName: 'Ava',
    lastName: 'Lee',
    pronouns: null,
    avatarUrl: null,
  };
  const anonymous = makeThread({ isAnonymous: true });

  it('masks the OP author, so the thread page agrees with the card', () => {
    const dto = toForumPostResponse(
      makePost({ isOp: true }),
      realAuthor,
      0,
      stranger,
      undefined,
      null,
      anonymous,
    );

    expect(dto.author).toEqual({
      handle: '',
      displayName: 'Anonymous member',
      avatarUrl: null,
    });
  });

  it('leaves a REPLY by somebody else in the same thread alone', () => {
    // Anonymity is the thread author's choice about their own byline. A reply
    // by another member is that member writing under their own name.
    const dto = toForumPostResponse(
      makePost({ isOp: false, authorId: 'replier-1' }),
      realAuthor,
      0,
      stranger,
      undefined,
      null,
      anonymous,
    );

    expect(dto.author.handle).toBe('ava');
  });

  it("masks the thread author's own reply inside their anonymous thread (SEC-05)", () => {
    const dto = toForumPostResponse(
      makePost({ isOp: false, authorId: 'author-1' }),
      realAuthor,
      0,
      stranger,
      undefined,
      null,
      anonymous,
    );

    expect(dto.author).toEqual({
      handle: '',
      displayName: 'Anonymous member',
      avatarUrl: null,
    });
    // The reply keeps its OP marker, so readers can follow the conversation.
    expect(dto.isByThreadAuthor).toBe(true);
  });

  it("masks the author's own reply for the author too, as the opening post is", () => {
    const dto = toForumPostResponse(
      makePost({ isOp: false, authorId: 'author-1' }),
      realAuthor,
      0,
      { userId: 'author-1', isModerator: false },
      undefined,
      null,
      anonymous,
    );

    expect(dto.author.displayName).toBe('Anonymous member');
    expect(dto.canEdit).toBe(true);
  });

  it("shows a moderator the real author of the author's own reply", () => {
    const dto = toForumPostResponse(
      makePost({ isOp: false, authorId: 'author-1' }),
      realAuthor,
      0,
      moderator,
      undefined,
      null,
      anonymous,
    );

    expect(dto.author.handle).toBe('ava');
    expect(dto.isByThreadAuthor).toBe(true);
  });

  it("keeps the author's name on their reply inside an official thread", () => {
    const dto = toForumPostResponse(
      makePost({ isOp: false, authorId: 'author-1' }),
      realAuthor,
      0,
      stranger,
      undefined,
      null,
      makeThread({ isOfficial: true }),
    );

    expect(dto.author.handle).toBe('ava');
    // The OP marker would tie the admin to the platform's byline.
    expect(dto.isByThreadAuthor).toBe(false);
  });

  it("marks the official thread author's reply for a moderator", () => {
    const dto = toForumPostResponse(
      makePost({ isOp: false, authorId: 'author-1' }),
      realAuthor,
      0,
      moderator,
      undefined,
      null,
      makeThread({ isOfficial: true }),
    );

    expect(dto.isByThreadAuthor).toBe(true);
  });

  it('drops the OP marker on a tombstoned reply', () => {
    const dto = toForumPostResponse(
      makePost({ isOp: false, authorId: 'author-1', deletedAt: new Date() }),
      realAuthor,
      0,
      stranger,
      undefined,
      null,
      anonymous,
    );

    expect(dto.isByThreadAuthor).toBe(false);
  });

  it('still shows a moderator the real OP author', () => {
    const dto = toForumPostResponse(
      makePost({ isOp: true }),
      realAuthor,
      0,
      moderator,
      undefined,
      null,
      anonymous,
    );

    expect(dto.author.handle).toBe('ava');
  });

  it('is a no-op for a caller that passes no thread', () => {
    const dto = toForumPostResponse(
      makePost({ isOp: true }),
      realAuthor,
      0,
      stranger,
    );

    expect(dto.author.handle).toBe('ava');
  });
});

describe('toForumThreadResponse composer fields', () => {
  const viewer = { userId: 'other-1', isModerator: false };

  it('passes the scalar composer fields through unchanged', () => {
    const dto = toForumThreadResponse(
      makeThread({
        kind: 'guide',
        contentWarnings: ['medical detail'],
        crossPosted: true,
        neighbourhood: 'Arroios',
        language: 'both',
        reviewState: 'approved',
        publishedAt: new Date('2026-07-23T10:00:00Z'),
      }),
      null,
      viewer,
    );

    expect(dto.kind).toBe('guide');
    expect(dto.contentWarnings).toEqual(['medical detail']);
    expect(dto.crossPosted).toBe(true);
    expect(dto.neighbourhood).toBe('Arroios');
    expect(dto.language).toBe('both');
    expect(dto.reviewState).toBe('approved');
    expect(dto.publishedAt).toBe('2026-07-23T10:00:00.000Z');
  });

  it('derives isPublished exactly as the service gate does', () => {
    // The mapper mirrors `isThreadPublished` by hand, because that function
    // lives in the module that imports THIS one and the reverse would be a
    // cycle. This is the spec that pins the two together: every case below is
    // asserted against the real predicate rather than against a literal.
    const cases: Partial<ForumThread>[] = [
      { publishedAt: new Date(Date.now() - 1000), reviewState: null },
      { publishedAt: new Date(Date.now() - 1000), reviewState: 'approved' },
      { publishedAt: new Date(Date.now() - 1000), reviewState: 'pending' },
      { publishedAt: new Date(Date.now() - 1000), reviewState: 'rejected' },
      { publishedAt: new Date(Date.now() + 60_000), reviewState: null },
      { publishedAt: new Date(Date.now() + 60_000), reviewState: 'approved' },
    ];

    for (const overrides of cases) {
      const thread = makeThread(overrides);
      expect(toForumThreadResponse(thread, null, viewer).isPublished).toBe(
        isThreadPublished(thread),
      );
    }

    // And the three states the composer's success screen has to tell apart.
    const live = toForumThreadResponse(makeThread(), null, viewer);
    expect(live.isPublished).toBe(true);

    const scheduled = toForumThreadResponse(
      makeThread({ publishedAt: new Date(Date.now() + 60_000) }),
      null,
      viewer,
    );
    expect(scheduled.isPublished).toBe(false);
    expect(new Date(scheduled.publishedAt).getTime()).toBeGreaterThan(
      Date.now(),
    );

    const awaitingReview = toForumThreadResponse(
      makeThread({ reviewState: 'pending' }),
      null,
      viewer,
    );
    expect(awaitingReview.isPublished).toBe(false);
    expect(awaitingReview.reviewState).toBe('pending');
  });

  describe('a thread its community archive holds (ENG-770)', () => {
    const DAY_MS = 24 * 60 * 60 * 1000;
    const communityArchivedAt = new Date(Date.now() - 10 * DAY_MS);
    const heldThread = (publishedAt: Date): ForumThread =>
      makeThread({
        communityId: 'community-1',
        fannedOutAt: null,
        publishedAt,
      });
    const respond = (thread: ForumThread, archivedAt: Date | null) =>
      toForumThreadResponse(
        thread,
        null,
        viewer,
        null,
        0,
        false,
        undefined,
        null,
        null,
        [],
        null,
        null,
        archivedAt,
      );

    it('is unpublished and flagged held once its time has passed', () => {
      const dto = respond(
        heldThread(new Date(Date.now() - 2 * DAY_MS)),
        communityArchivedAt,
      );
      expect(dto.isPublished).toBe(false);
      expect(dto.isHeldByArchive).toBe(true);
    });

    it('is unpublished and flagged held while its time is still ahead', () => {
      const dto = respond(
        heldThread(new Date(Date.now() + DAY_MS)),
        communityArchivedAt,
      );
      expect(dto.isPublished).toBe(false);
      expect(dto.isHeldByArchive).toBe(true);
    });

    it('goes live with no flag once the community is unarchived', () => {
      const dto = respond(heldThread(new Date(Date.now() - 2 * DAY_MS)), null);
      expect(dto.isPublished).toBe(true);
      expect(dto.isHeldByArchive).toBe(false);
    });

    it('leaves a scheduled thread in a live community as it was', () => {
      const dto = respond(heldThread(new Date(Date.now() + DAY_MS)), null);
      expect(dto.isPublished).toBe(false);
      expect(dto.isHeldByArchive).toBe(false);
    });

    it('leaves a thread that announced itself before the archive live', () => {
      const dto = respond(
        makeThread({
          communityId: 'community-1',
          publishedAt: new Date(Date.now() - 20 * DAY_MS),
          fannedOutAt: new Date(Date.now() - 20 * DAY_MS),
        }),
        communityArchivedAt,
      );
      expect(dto.isPublished).toBe(true);
      expect(dto.isHeldByArchive).toBe(false);
    });

    it('defaults to no hold when the caller passes no archive stamp', () => {
      const dto = toForumThreadResponse(
        heldThread(new Date(Date.now() - 2 * DAY_MS)),
        null,
        viewer,
      );
      expect(dto.isHeldByArchive).toBe(false);
    });
  });

  it('derives isClosed from closesAt', () => {
    const past = toForumThreadResponse(
      makeThread({ closesAt: new Date(Date.now() - 1000) }),
      null,
      viewer,
    );
    const future = toForumThreadResponse(
      makeThread({ closesAt: new Date(Date.now() + 60_000) }),
      null,
      viewer,
    );

    expect(past.isClosed).toBe(true);
    expect(future.isClosed).toBe(false);
    // Null means the thread never auto-closes, which is not the same fact as
    // "closed", and is why `closesAt` stays on the wire beside `isClosed`.
    expect(toForumThreadResponse(makeThread(), null, viewer).isClosed).toBe(
      false,
    );
    expect(
      toForumThreadResponse(makeThread(), null, viewer).closesAt,
    ).toBeNull();
  });
});

// PRD-408: the thread page offers the credited member a way to take their name
// off, so the response has to say whether the viewer IS that member.
describe('toForumThreadResponse viewerIsCoAuthor', () => {
  const coAuthored = makeThread({ coAuthorId: 'bo-1' });

  it('viewerIsCoAuthor is true only for the co-author', () => {
    const coAuthorView = toForumThreadResponse(coAuthored, null, {
      userId: 'bo-1',
      isModerator: false,
    });
    const authorView = toForumThreadResponse(coAuthored, null, {
      userId: 'author-1',
      isModerator: false,
    });
    const moderatorView = toForumThreadResponse(coAuthored, null, {
      userId: 'mod-1',
      isModerator: true,
    });
    const strangerView = toForumThreadResponse(coAuthored, null, {
      userId: 'other-1',
      isModerator: false,
    });

    expect(coAuthorView.viewerIsCoAuthor).toBe(true);
    expect(authorView.viewerIsCoAuthor).toBe(false);
    expect(moderatorView.viewerIsCoAuthor).toBe(false);
    expect(strangerView.viewerIsCoAuthor).toBe(false);
  });

  it('is false for everybody on a thread with no co-author', () => {
    // A neutral viewer carries an empty id; a thread with no credit must not
    // match it through a null comparison.
    const neutralView = toForumThreadResponse(makeThread(), null, {
      userId: '',
      isModerator: false,
    });

    expect(neutralView.viewerIsCoAuthor).toBe(false);
  });

  it('stays true for the co-author on an anonymous thread', () => {
    // The byline hides both names from other readers, and the credited member
    // still knows they are credited, so they can still withdraw.
    const anonymousView = toForumThreadResponse(
      makeThread({ coAuthorId: 'bo-1', isAnonymous: true }),
      null,
      { userId: 'bo-1', isModerator: false },
    );

    expect(anonymousView.coAuthor).toBeNull();
    expect(anonymousView.viewerIsCoAuthor).toBe(true);
  });
});

describe('toForumThreadResponse funding', () => {
  const viewer = { userId: 'viewer-1', isModerator: false };

  function fundingRow(
    overrides: Partial<ForumThreadFunding> = {},
  ): ForumThreadFunding {
    return {
      threadId: 'thread-1',
      linkUrl: 'https://www.gofundme.com/f/help-ana',
      linkKey: 'gofundme.com/f/help-ana',
      updatedAt: new Date('2026-10-01T10:00:00.000Z'),
      funderName: null,
      amountMin: null,
      amountMax: null,
      deadline: null,
      eligibility: [],
      scope: null,
      goalAmount: null,
      askPurpose: null,
      beneficiary: null,
      endsAt: null,
      endedAt: null,
      endedReason: null,
      approvedAt: null,
      ...overrides,
    };
  }

  it('is null on a thread with no funding row', () => {
    const response = toForumThreadResponse(makeThread(), null, viewer);
    expect(response.funding).toBeNull();
  });

  it('maps a call with its host and a closing state', () => {
    const deadline = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);
    const response = toForumThreadResponse(
      makeThread({ kind: 'call', category: 'funding' }),
      null,
      viewer,
      null,
      0,
      false,
      undefined,
      null,
      null,
      [],
      null,
      fundingRow({
        linkUrl: 'https://www.gulbenkian.pt/bolsas/arte-queer',
        funderName: 'Fundação Gulbenkian',
        amountMax: 5000,
        deadline,
        eligibility: ['individuals', 'retired'],
        scope: 'national',
      }),
    );

    expect(response.funding).toEqual(
      expect.objectContaining({
        linkHost: 'gulbenkian.pt',
        funderName: 'Fundação Gulbenkian',
        amountMax: 5000,
        deadline: deadline.toISOString(),
        eligibility: ['individuals'],
        scope: 'national',
        callState: 'closing',
        askState: null,
      }),
    );
  });

  it('maps an approved ask as active with its approval date', () => {
    const approvedAt = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const response = toForumThreadResponse(
      makeThread({ kind: 'ask', category: 'funding', reviewState: 'approved' }),
      null,
      viewer,
      makePost({ isOp: true }),
      0,
      false,
      undefined,
      null,
      null,
      [],
      null,
      fundingRow({
        goalAmount: 1200,
        askPurpose: 'healthcare',
        beneficiary: 'self',
        approvedAt,
      }),
    );

    expect(response.funding).toEqual(
      expect.objectContaining({
        linkHost: 'gofundme.com',
        goalAmount: 1200,
        askPurpose: 'healthcare',
        beneficiary: 'self',
        approvedAt: approvedAt.toISOString(),
        askState: 'active',
        callState: null,
      }),
    );
  });

  function callResponse(
    moderation?: { hidden: boolean; removed: boolean },
    opDeletedAt: Date | null = null,
  ) {
    return toForumThreadResponse(
      makeThread({ kind: 'call', category: 'funding' }),
      null,
      viewer,
      makePost({ isOp: true, deletedAt: opDeletedAt }),
      0,
      false,
      moderation,
      null,
      null,
      [],
      null,
      fundingRow({ funderName: 'Fundação Gulbenkian' }),
    );
  }

  it('keeps the funding view for a visible OP', () => {
    expect(
      callResponse({ hidden: false, removed: false }).funding,
    ).not.toBeNull();
  });

  it('is null for an OP a moderator removed', () => {
    expect(callResponse({ hidden: true, removed: true }).funding).toBeNull();
  });

  it('is null for an OP a moderator hid', () => {
    expect(callResponse({ hidden: true, removed: false }).funding).toBeNull();
  });

  it('is null for a tombstoned OP', () => {
    expect(callResponse(undefined, new Date()).funding).toBeNull();
  });

  it('maps a pending ask as pending', () => {
    const response = toForumThreadResponse(
      makeThread({ kind: 'ask', category: 'funding', reviewState: 'pending' }),
      null,
      viewer,
      makePost({ isOp: true }),
      0,
      false,
      undefined,
      null,
      null,
      [],
      null,
      fundingRow({
        goalAmount: 1200,
        askPurpose: 'legal',
        beneficiary: 'self',
      }),
    );
    expect(response.funding?.askState).toBe('pending');
  });

  // The OP cascades with an erased author's account, so an ask with no OP
  // left has nobody behind its donate link.
  it('is null for an ask whose opening post is gone', () => {
    const response = toForumThreadResponse(
      makeThread({
        kind: 'ask',
        category: 'funding',
        reviewState: 'approved',
        authorId: null,
      }),
      null,
      viewer,
      null,
      0,
      false,
      undefined,
      null,
      null,
      [],
      null,
      fundingRow({
        goalAmount: 1200,
        askPurpose: 'healthcare',
        beneficiary: 'self',
      }),
    );
    expect(response.funding).toBeNull();
  });

  it('keeps the funding view of a call whose opening post is gone', () => {
    const response = toForumThreadResponse(
      makeThread({ kind: 'call', category: 'funding' }),
      null,
      viewer,
      null,
      0,
      false,
      undefined,
      null,
      null,
      [],
      null,
      fundingRow({ funderName: 'Fundação Gulbenkian' }),
    );
    expect(response.funding?.funderName).toBe('Fundação Gulbenkian');
  });
});

describe('hostOfStoredLink', () => {
  it('lowercases the host and strips one leading www.', () => {
    expect(hostOfStoredLink('https://WWW.GoFundMe.com/f/help-ana')).toBe(
      'gofundme.com',
    );
  });

  it('answers an empty host for a row that no longer parses', () => {
    expect(hostOfStoredLink('not a url')).toBe('');
  });
});

// An inactive author (deactivated, suspended or in the deletion grace period)
// reaches the forum as `MemberLookup`'s placeholder ref.
describe('toAuthorSummary for an inactive member', () => {
  const inactiveRef: MemberRef = {
    slug: '',
    firstName: '',
    lastName: '',
    pronouns: null,
    avatarUrl: null,
    isInactiveMember: true,
  };

  it('carries the flag, keeps the handle empty and never a blank name', () => {
    expect(toAuthorSummary(inactiveRef)).toEqual({
      handle: '',
      displayName: 'Deactivated member',
      avatarUrl: null,
      isInactiveMember: true,
    });
  });

  it('labels an inactive reply author on the post response', () => {
    const dto = toForumPostResponse(makePost(), inactiveRef, 0, {
      userId: 'other-1',
      isModerator: false,
    });
    expect(dto.author.isInactiveMember).toBe(true);
    expect(dto.author.displayName).not.toBe('');
  });

  it('leaves the flag off an active author', () => {
    expect(
      toAuthorSummary({
        slug: 'ava',
        firstName: 'Ava',
        lastName: 'Lee',
        pronouns: null,
        avatarUrl: null,
      }),
    ).not.toHaveProperty('isInactiveMember');
  });
});

describe('toPostPhotoViews avatar keys (SEC-170)', () => {
  const API_BASE = 'https://api.queerpulse.app';
  const POST_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const AUTHOR_ID = '11111111-1111-4111-8111-111111111111';
  const MEMBER_AVATAR_KEY =
    'member-avatars/dddddddd-dddd-4ddd-8ddd-dddddddddddd/eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee.png';
  const LEGACY_AVATAR_KEY = `avatars/${AUTHOR_ID}/ffffffff-ffff-4fff-8fff-ffffffffffff.jpg`;
  const post = { id: POST_ID, image: null, authorId: AUTHOR_ID };

  function photoRow(storageKey: string, position: number): ForumPostPhoto {
    return {
      id: `row-${position}`,
      postId: POST_ID,
      storageKey,
      alt: null,
      position,
    } as unknown as ForumPostPhoto;
  }

  beforeEach(() => {
    resetImageUrlBaseForTesting();
    setImageUrlBase(API_BASE);
  });

  afterEach(() => {
    resetImageUrlBaseForTesting();
  });

  it('never hands a reader the raw avatar URL, for either key shape', () => {
    const views = toPostPhotoViews(
      post,
      [photoRow(MEMBER_AVATAR_KEY, 0), photoRow(LEGACY_AVATAR_KEY, 1)],
      { userId: 'reader-1', isModerator: false },
    );
    expect(views.map((view) => view.url)).toEqual([
      expect.stringMatching(
        new RegExp(`^${API_BASE}/files/forum-posts/${POST_ID}/photos/0\\?v=`),
      ),
      expect.stringMatching(
        new RegExp(`^${API_BASE}/files/forum-posts/${POST_ID}/photos/1\\?v=`),
      ),
    ]);
    expect(views.map((view) => view.url).join(' ')).not.toContain('avatars/');
  });

  it('renders the legacy image column the same way for a signed-out reader', () => {
    const views = toPostPhotoViews({ ...post, image: MEMBER_AVATAR_KEY }, []);
    expect(views[0]?.url).toMatch(
      new RegExp(`^${API_BASE}/files/forum-posts/${POST_ID}/photos/0\\?v=`),
    );
  });

  it('keeps the author and a moderator on the raw key URL', () => {
    for (const viewer of [
      { userId: AUTHOR_ID, isModerator: false },
      { userId: 'moderator-1', isModerator: true },
    ]) {
      expect(
        toPostPhotoViews(post, [photoRow(MEMBER_AVATAR_KEY, 0)], viewer)[0]
          ?.url,
      ).toBe(`${API_BASE}/files/${MEMBER_AVATAR_KEY}`);
    }
  });
});
