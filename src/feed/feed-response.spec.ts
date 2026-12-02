import { inactiveMemberRef, MemberRef } from '../common/member-ref';
import { CommunityPost } from '../communities/entities/community-post.entity';
import {
  Community,
  CommunityKind,
} from '../communities/entities/community.entity';
import type { CinemaNewFilmsGroup } from '../cinema/cinema-feed-source.service';
import type { CinemaTitleCard } from '../cinema/cinema-response';
import { ForumThread } from '../forum/entities/forum-thread.entity';
import type { MemberPhotoFraming } from '../profiles/member-photo-framing';
import { Profile, ProfileVisibility } from '../users/entities/profile.entity';
import {
  cinemaNewFilmsToFeedItem,
  communityNewMemberToFeedItem,
  communityPostToFeedItem,
  forumThreadToFeedItem,
  newMemberToFeedItem,
} from './feed-response';

// Only the columns the two mappers read. The cast keeps each fixture to the
// fields a test is about; `feed.service.spec.ts` carries the full rows.
const baseThread = (overrides: Partial<ForumThread> = {}): ForumThread =>
  ({
    id: 'thread-1',
    slug: 'hello-world',
    title: 'Hello world',
    authorId: 'author-1',
    category: 'support',
    isOfficial: false,
    isAnonymous: false,
    contentWarnings: [],
    replyCount: 2,
    opVoteCount: 0,
    createdAt: new Date('2026-07-09T00:00:00.000Z'),
    ...overrides,
  }) as ForumThread;

const basePost = (overrides: Partial<CommunityPost> = {}): CommunityPost =>
  ({
    id: 'post-1',
    communityId: null,
    authorId: 'author-1',
    body: 'Hello from a flat post',
    createdAt: new Date('2026-07-10T00:00:00.000Z'),
    ...overrides,
  }) as CommunityPost;

const author: MemberRef = {
  slug: 'ava',
  firstName: 'Ava',
  lastName: 'Lee',
  pronouns: 'she/her',
  avatarUrl: null,
};

// Only the columns `newMemberToFeedItem` reads.
const profileWith = (overrides: Partial<Profile> = {}): Profile =>
  ({
    userId: 'member-1',
    slug: 'ava',
    firstName: 'Ava',
    lastName: 'Lee',
    tagline: null,
    bio: null,
    visibility: ProfileVisibility.Open,
    hoodVisible: false,
    location: null,
    tags: [],
    photoFraming: null,
    createdAt: new Date('2026-07-12T00:00:00.000Z'),
    ...overrides,
  }) as Profile;

const refWith = (overrides: Partial<MemberRef> = {}): MemberRef => ({
  ...author,
  ...overrides,
});

const FRAMING: MemberPhotoFraming = { focusX: 0.25, focusY: 0.4, zoom: 1.5 };

const STUDIO_ORIGINS = ['https://queerpulse.test'];
const STUDIO_TRACK_ID = '0f8a3c2e-5b1d-4e6f-9a7b-1c2d3e4f5a6b';
const GROUP_AT = new Date('2026-12-02T10:00:00.000Z');

const filmCard = (id: string, slug: string, title: string): CinemaTitleCard =>
  ({ id, slug, title }) as CinemaTitleCard;

const filmGroup = (
  overrides: Partial<CinemaNewFilmsGroup> = {},
): CinemaNewFilmsGroup => ({
  lisbonDay: '2026-12-02',
  groupAt: GROUP_AT,
  titleIds: ['t2', 't1'],
  filmCount: 2,
  ...overrides,
});

describe('feed-response mappers', () => {
  describe('forumThreadToFeedItem', () => {
    it('maps an anonymous thread to a null actor with bylineMask anonymous', () => {
      const item = forumThreadToFeedItem(
        baseThread({ isAnonymous: true }),
        author,
      );

      expect(item.actor).toBeNull();
      expect(item.bylineMask).toBe('anonymous');
    });

    it('official wins over anonymous', () => {
      const item = forumThreadToFeedItem(
        baseThread({ isAnonymous: true, isOfficial: true }),
        author,
      );

      expect(item.actor).toBeNull();
      expect(item.bylineMask).toBe('official');
    });

    it('keeps the author and a null bylineMask on an ordinary thread', () => {
      const item = forumThreadToFeedItem(baseThread(), author);

      expect(item.actor).toMatchObject({
        handle: 'ava',
        displayName: 'Ava Lee',
      });
      expect(item.bylineMask).toBeNull();
    });

    it('carries contentWarnings and category', () => {
      const item = forumThreadToFeedItem(
        baseThread({ contentWarnings: ['grief', 'violence'] }),
        author,
        {
          excerpt: 'A hard week.',
          replyCount: 1,
          opPostId: 'op-1',
          opVoteCount: 0,
          hasViewerVoted: false,
        },
      );

      expect(item.contentWarnings).toEqual(['grief', 'violence']);
      expect(item.category).toBe('support');
      // Kept for clients that still read the English line.
      expect(item.summary).toBe('support · 1 reply');
    });

    it('carries the like state off the card (FEED-LIKE)', () => {
      const item = forumThreadToFeedItem(baseThread(), author, {
        excerpt: 'A hard week.',
        replyCount: 1,
        opPostId: 'op-1',
        opVoteCount: 5,
        hasViewerVoted: true,
      });

      expect(item.opPostId).toBe('op-1');
      expect(item.reactionCount).toBe(5);
      expect(item.myReaction).toBe('like');
    });

    it('has no like affordance without a card, falling back to the stored vote count', () => {
      const item = forumThreadToFeedItem(
        baseThread({ opVoteCount: 3 }),
        author,
      );

      expect(item.opPostId).toBeNull();
      expect(item.reactionCount).toBe(3);
      expect(item.myReaction).toBeNull();
    });
  });

  describe('communityPostToFeedItem', () => {
    it('a flat community post has an empty title', () => {
      const item = communityPostToFeedItem(
        basePost(),
        null,
        author,
        STUDIO_ORIGINS,
      );

      expect(item.title).toBe('');
      expect(item.link).toBe('/feed');
      expect(item.studioLink).toBeNull();
    });

    it('links a book club post to its book club permalink and labels its kind', () => {
      const item = communityPostToFeedItem(
        basePost({ communityId: 'club-1' }),
        {
          id: 'club-1',
          name: 'Page Turners',
          slug: 'club',
          kind: CommunityKind.BookClub,
        } as Community,
        author,
        STUDIO_ORIGINS,
      );

      expect(item.link).toBe('/book-club/club/post/post-1');
      expect(item.communityKind).toBe('book_club');
    });

    it('a flat post carries a null communityKind', () => {
      const item = communityPostToFeedItem(
        basePost(),
        null,
        author,
        STUDIO_ORIGINS,
      );

      expect(item.communityKind).toBeNull();
    });
  });

  describe('communityPostToFeedItem Studio link (Studio rich cards)', () => {
    it('carries the canonical path of the first Studio link and leaves it out of the summary', () => {
      const item = communityPostToFeedItem(
        basePost({
          body: `New one from Lua https://queerpulse.test/studio/track?id=${STUDIO_TRACK_ID.toUpperCase()}&t=42`,
        }),
        null,
        author,
        STUDIO_ORIGINS,
      );

      expect(item.studioLink).toBe(`/studio/track?id=${STUDIO_TRACK_ID}&t=42`);
      expect(item.summary).toBe('New one from Lua');
    });

    it('carries the readable path of a playlist link', () => {
      const item = communityPostToFeedItem(
        basePost({
          body: 'new playlist https://queerpulse.test/studio/playlist/late-night-052f33ca',
        }),
        null,
        author,
        STUDIO_ORIGINS,
      );

      expect(item.studioLink).toBe('/studio/playlist/late-night-052f33ca');
      expect(item.summary).toBe('new playlist');
    });

    it('reads a markdown-wrapped Studio link as its label in the summary', () => {
      const item = communityPostToFeedItem(
        basePost({
          body: `listen to [the EP](https://queerpulse.test/studio/album?id=${STUDIO_TRACK_ID}) tonight`,
        }),
        null,
        author,
        STUDIO_ORIGINS,
      );

      expect(item.studioLink).toBe(`/studio/album?id=${STUDIO_TRACK_ID}`);
      expect(item.summary).toBe('listen to the EP tonight');
    });

    it('finds a link that sits past the 220 character summary window', () => {
      const item = communityPostToFeedItem(
        basePost({
          body: `${'a'.repeat(300)}\nhttps://queerpulse.test/studio/album?id=${STUDIO_TRACK_ID}`,
        }),
        null,
        author,
        STUDIO_ORIGINS,
      );

      expect(item.studioLink).toBe(`/studio/album?id=${STUDIO_TRACK_ID}`);
      expect(item.summary).toHaveLength(220);
      expect(item.summary).not.toContain('studio');
    });

    it('reads a root-relative Studio path', () => {
      const item = communityPostToFeedItem(
        basePost({ body: `/studio/collection?id=${STUDIO_TRACK_ID}` }),
        null,
        author,
        STUDIO_ORIGINS,
      );

      expect(item.studioLink).toBe(`/studio/collection?id=${STUDIO_TRACK_ID}`);
      expect(item.summary).toBe('');
    });

    it('keeps a Studio path on another host as plain text', () => {
      const body = `look https://elsewhere.example/studio/track?id=${STUDIO_TRACK_ID}`;
      const item = communityPostToFeedItem(
        basePost({ body }),
        null,
        author,
        STUDIO_ORIGINS,
      );

      expect(item.studioLink).toBeNull();
      expect(item.summary).toBe(body);
    });

    it('keeps a preview link as plain text', () => {
      const body = `early mix https://queerpulse.test/studio/preview/${'b'.repeat(43)}`;
      const item = communityPostToFeedItem(
        basePost({ body }),
        null,
        author,
        STUDIO_ORIGINS,
      );

      expect(item.studioLink).toBeNull();
      expect(item.summary).toBe(body);
    });

    it('blanks the Studio link and the summary of a tombstoned post', () => {
      const item = communityPostToFeedItem(
        basePost({
          body: `https://queerpulse.test/studio/track?id=${STUDIO_TRACK_ID}`,
          deletedAt: new Date('2026-07-11T00:00:00.000Z'),
        }),
        null,
        author,
        STUDIO_ORIGINS,
      );

      expect(item.studioLink).toBeNull();
      expect(item.summary).toBe('');
    });

    it('sets no Studio link on a forum thread', () => {
      expect(forumThreadToFeedItem(baseThread(), author).studioLink).toBeNull();
    });
  });

  describe('cinemaNewFilmsToFeedItem (New on Cinema)', () => {
    it('renders a group of two as one item that links to Cinema', () => {
      const item = cinemaNewFilmsToFeedItem(
        filmGroup(),
        new Map([
          ['t2', filmCard('t2', 'second-film', 'Second Film')],
          ['t1', filmCard('t1', 'night-swim', 'Night Swim')],
        ]),
      );

      expect(item).toMatchObject({
        id: 't2',
        type: 'cinema_new_films',
        createdAt: '2026-12-02T10:00:00.000Z',
        title: '2 new films on Cinema',
        summary: '',
        link: '/cinema',
        actor: null,
        studioLink: null,
        cinemaLink: null,
        cinemaNewFilms: { day: '2026-12-02', filmCount: 2 },
      });
      expect(item?.cinemaNewFilms?.films.map((film) => film.id)).toEqual([
        't2',
        't1',
      ]);
    });

    it('renders a group whose other films dropped as the single layout', () => {
      const item = cinemaNewFilmsToFeedItem(
        filmGroup(),
        new Map([['t1', filmCard('t1', 'night-swim', 'Night Swim')]]),
      );

      expect(item).toMatchObject({
        id: 't1',
        title: 'Night Swim',
        link: '/cinema/films/night-swim',
        cinemaNewFilms: { filmCount: 1 },
      });
    });

    it('keeps the day count of films beyond the ones listed', () => {
      const item = cinemaNewFilmsToFeedItem(
        filmGroup({ titleIds: ['t2', 't1'], filmCount: 9 }),
        new Map([
          ['t2', filmCard('t2', 'second-film', 'Second Film')],
          ['t1', filmCard('t1', 'night-swim', 'Night Swim')],
        ]),
      );

      expect(item).toMatchObject({
        title: '9 new films on Cinema',
        cinemaNewFilms: { filmCount: 9 },
      });
    });

    it('leaves out a group with no visible film', () => {
      expect(cinemaNewFilmsToFeedItem(filmGroup(), new Map())).toBeNull();
    });
  });

  describe('communityPostToFeedItem Cinema link', () => {
    it('carries the first film link of a post as cinemaLink and takes it out of the summary', () => {
      const item = communityPostToFeedItem(
        basePost({
          body: 'watch https://queerpulse.test/cinema/films/night-swim tonight',
        }),
        null,
        author,
        STUDIO_ORIGINS,
      );

      expect(item).toMatchObject({
        cinemaLink: '/cinema/films/night-swim',
        summary: 'watch tonight',
        studioLink: null,
      });
    });

    it('carries a Studio link and a film link together', () => {
      const item = communityPostToFeedItem(
        basePost({
          body: `listen https://queerpulse.test/studio/track?id=${STUDIO_TRACK_ID} then watch https://queerpulse.test/cinema/films/night-swim`,
        }),
        null,
        author,
        STUDIO_ORIGINS,
      );

      expect(item.studioLink).toBe(`/studio/track?id=${STUDIO_TRACK_ID}`);
      expect(item.cinemaLink).toBe('/cinema/films/night-swim');
      expect(item.summary).not.toContain('https://');
      expect(item.summary).not.toContain('/cinema/');
    });

    it('keeps a non-film Cinema link in the summary', () => {
      const body = 'meet her https://queerpulse.test/cinema/filmmakers/ana';
      const item = communityPostToFeedItem(
        basePost({ body }),
        null,
        author,
        STUDIO_ORIGINS,
      );

      expect(item.cinemaLink).toBeNull();
      expect(item.summary).toBe(body);
    });

    it('carries no cinemaLink on a blanked post or any other item type', () => {
      const blanked = communityPostToFeedItem(
        basePost({
          body: 'https://queerpulse.test/cinema/films/night-swim',
          deletedAt: new Date('2026-07-11T00:00:00.000Z'),
        }),
        null,
        author,
        STUDIO_ORIGINS,
      );

      expect(blanked.cinemaLink).toBeNull();
      expect(forumThreadToFeedItem(baseThread(), author).cinemaLink).toBeNull();
      expect(
        newMemberToFeedItem(profileWith(), refWith()).cinemaLink,
      ).toBeNull();
    });
  });

  describe('new member photo framing', () => {
    it('carries the profile framing next to the actor photo', () => {
      const item = newMemberToFeedItem(
        profileWith({ photoFraming: FRAMING }),
        refWith({ avatarUrl: 'https://x/a.png' }),
      );

      expect(item.photoFraming).toEqual(FRAMING);
    });

    it('withholds it when the actor photo is hidden', () => {
      const item = newMemberToFeedItem(
        profileWith({ photoFraming: FRAMING }),
        refWith({ avatarUrl: null }),
      );

      expect(item.actor?.avatarUrl).toBeNull();
      expect(item.photoFraming).toBeNull();
    });

    it('withholds it when the stored photo does not render', () => {
      const item = newMemberToFeedItem(
        profileWith({ photoFraming: FRAMING }),
        refWith({ avatarUrl: 'http://x/a.png' }),
      );

      expect(item.actor?.avatarUrl).toBeNull();
      expect(item.photoFraming).toBeNull();
    });

    it('withholds it from an inactive member stand-in', () => {
      const item = newMemberToFeedItem(
        profileWith({ photoFraming: FRAMING }),
        inactiveMemberRef(),
      );

      expect(item.photoFraming).toBeNull();
    });

    it('carries a community joiner framing next to their photo', () => {
      const item = communityNewMemberToFeedItem(
        'm1',
        new Date(),
        refWith({ avatarUrl: 'https://x/a.png' }),
        null,
        undefined,
        undefined,
        FRAMING,
      );

      expect(item.photoFraming).toEqual(FRAMING);
    });

    it('withholds a community joiner framing from an inactive member stand-in', () => {
      const item = communityNewMemberToFeedItem(
        'm1',
        new Date(),
        inactiveMemberRef(),
        null,
        undefined,
        undefined,
        FRAMING,
      );

      expect(item.photoFraming).toBeNull();
    });

    it('answers null for a community joiner without framing', () => {
      const item = communityNewMemberToFeedItem(
        'm1',
        new Date(),
        refWith({ avatarUrl: 'https://x/a.png' }),
        null,
      );

      expect(item.photoFraming).toBeNull();
    });
  });
});
