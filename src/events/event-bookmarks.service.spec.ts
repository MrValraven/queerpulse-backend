import { NotFoundException } from '@nestjs/common';
import { EventBookmarksService } from './event-bookmarks.service';
import { EventReadScopeService } from './event-read-scope.service';

// Chainable insert-builder stub (bookmark uses `.insert().into().values().orIgnore().execute()`).
function insertQbStub() {
  const qb: Record<string, jest.Mock> = {};
  for (const method of ['insert', 'into', 'values', 'orIgnore']) {
    qb[method] = jest.fn().mockReturnValue(qb);
  }
  qb.execute = jest.fn().mockResolvedValue(undefined);
  return qb;
}

// Chainable select-builder stub for `listSaved`. `setParameter` and
// `getParameters` serve the read scope's once-per-builder marker. The type
// names `andWhere` so specs read its calls without an undefined check.
type SelectQbStub = Record<string, jest.Mock> & { andWhere: jest.Mock };

function selectQbStub(rows: unknown[]): SelectQbStub {
  const qb = { andWhere: jest.fn() } as SelectQbStub;
  for (const method of [
    'innerJoin',
    'where',
    'andWhere',
    'orderBy',
    'offset',
    'limit',
    'setParameter',
  ]) {
    qb[method] = jest.fn().mockReturnValue(qb);
  }
  qb.getParameters = jest.fn().mockReturnValue({});
  qb.getMany = jest.fn().mockResolvedValue(rows);
  return qb;
}

function build() {
  const insertQb = insertQbStub();
  const bookmarks = {
    createQueryBuilder: jest.fn().mockReturnValue(insertQb),
    delete: jest.fn().mockResolvedValue({ affected: 1 }),
    find: jest.fn().mockResolvedValue([]),
    exists: jest.fn().mockResolvedValue(false),
  };
  const events = {
    createQueryBuilder: jest.fn(),
    findOne: jest.fn(),
  };
  // `exists` backs the bookmark write's organizer check; `find` the saved
  // list's draft fact (F3), which lets host and co-hosts keep their drafts.
  const cohosts = {
    exists: jest.fn().mockResolvedValue(false),
    find: jest.fn().mockResolvedValue([]),
  };
  // Defaults to "always admit" (`assertViewable`) / "pass every fetched
  // event through unfiltered" (`filterViewable`) — individual tests override
  // to exercise the gate/filter itself.
  const audienceGate = {
    assertViewable: jest.fn().mockResolvedValue(undefined),
    filterViewable: jest.fn((events: unknown[]) => Promise.resolve(events)),
  };
  // SEC-111: the host block filter; a stub that hands the builder back.
  const blockFilter = {
    excludeBlocked: jest.fn((queryBuilder: unknown) => queryBuilder),
  };
  // A real read scope over the stubs above, so the cases below still read
  // the block filter and the audience gate it drives for `savedList`. The
  // `savedList` row reads no connections, communities or moderation state:
  // its takedown is SQL (F3) and its space rule sits inside the gate (F5).
  const readScope = new EventReadScopeService(
    events as never,
    cohosts as never,
    {} as never,
    {} as never,
    blockFilter as never,
    {} as never,
    audienceGate as never,
  );
  const service = new EventBookmarksService(
    bookmarks as never,
    events as never,
    cohosts as never,
    audienceGate as never,
    readScope,
  );
  return {
    service,
    bookmarks,
    events,
    cohosts,
    audienceGate,
    blockFilter,
    insertQb,
  };
}

describe('EventBookmarksService', () => {
  describe('bookmark', () => {
    it('resolves the slug and inserts idempotently, always reporting bookmarked:true', async () => {
      const { service, events, insertQb } = build();
      events.findOne.mockResolvedValue({ id: 'event-1' });

      const result = await service.bookmark('me', 'pride-picnic');

      expect(insertQb.orIgnore).toHaveBeenCalled(); // ON CONFLICT DO NOTHING
      expect(insertQb.execute).toHaveBeenCalledTimes(1);
      expect(result).toEqual({ bookmarked: true });
    });

    it('404s on an unknown slug', async () => {
      const { service, events } = build();
      events.findOne.mockResolvedValue(null);

      await expect(service.bookmark('me', 'ghost')).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    // Fix round 2 (Task A, write direction): a member cannot bookmark an
    // event they cannot view — gated through the SAME shared
    // `EventAudienceGateService.assertViewable` the RSVP path uses.
    it('gates the write through assertViewable and rejects (404) when the gate rejects', async () => {
      const { service, events, audienceGate, insertQb } = build();
      events.findOne.mockResolvedValue({
        id: 'event-1',
        hostId: 'host',
        visibility: 'network',
      });
      audienceGate.assertViewable.mockRejectedValue(
        new NotFoundException('Event not found'),
      );

      await expect(
        service.bookmark('stranger', 'network-only-gathering'),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(insertQb.execute).not.toHaveBeenCalled(); // never persisted
    });

    it('computes isOrganizer from the host id, without a co-host lookup', async () => {
      const { service, events, cohosts, audienceGate } = build();
      events.findOne.mockResolvedValue({ id: 'event-1', hostId: 'host' });

      await service.bookmark('host', 'my-own-event');

      expect(cohosts.exists).not.toHaveBeenCalled();
      expect(audienceGate.assertViewable).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'event-1' }),
        'host',
        true,
      );
    });

    it('computes isOrganizer via a co-host row when the caller is not the host', async () => {
      const { service, events, cohosts, audienceGate } = build();
      events.findOne.mockResolvedValue({ id: 'event-1', hostId: 'host' });
      cohosts.exists.mockResolvedValue(true);

      await service.bookmark('cohost', 'someones-event');

      expect(cohosts.exists).toHaveBeenCalledWith({
        where: { eventId: 'event-1', userId: 'cohost' },
      });
      expect(audienceGate.assertViewable).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'event-1' }),
        'cohost',
        true,
      );
    });
  });

  describe('removeBookmark', () => {
    it("deletes the caller's bookmark and reports bookmarked:false", async () => {
      const { service, events, bookmarks } = build();
      events.findOne.mockResolvedValue({ id: 'event-1' });

      const result = await service.removeBookmark('me', 'pride-picnic');

      expect(bookmarks.delete).toHaveBeenCalledWith({
        eventId: 'event-1',
        userId: 'me',
      });
      expect(result).toEqual({ bookmarked: false });
    });

    it('is idempotent — removing an absent bookmark still reports bookmarked:false', async () => {
      const { service, events, bookmarks } = build();
      events.findOne.mockResolvedValue({ id: 'event-1' });
      bookmarks.delete.mockResolvedValue({ affected: 0 });

      await expect(
        service.removeBookmark('me', 'pride-picnic'),
      ).resolves.toEqual({
        bookmarked: false,
      });
    });

    it('404s on an unknown slug', async () => {
      const { service, events } = build();
      events.findOne.mockResolvedValue(null);

      await expect(
        service.removeBookmark('me', 'ghost'),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('listSaved', () => {
    it('joins bookmarks to events, newest-saved first, bounded by offset/limit', async () => {
      const { service, events } = build();
      const qb = selectQbStub([{ id: 'event-1' }]);
      events.createQueryBuilder.mockReturnValue(qb);

      const result = await service.listSaved('me', 0, 20);

      expect(qb.innerJoin).toHaveBeenCalled();
      expect(qb.orderBy).toHaveBeenCalledWith('b.created_at', 'DESC');
      expect(qb.offset).toHaveBeenCalledWith(0);
      expect(qb.limit).toHaveBeenCalledWith(20);
      expect(result).toEqual([{ id: 'event-1' }]);
    });

    it('drops saved events whose host and the viewer blocked each other, in the query', async () => {
      const { service, events, blockFilter } = build();
      const qb = selectQbStub([]);
      events.createQueryBuilder.mockReturnValue(qb);

      await service.listSaved('me', 0, 20);

      expect(blockFilter.excludeBlocked).toHaveBeenCalledWith(
        qb,
        'me',
        '"e"."host_id"',
      );
    });

    // Fix round 3 (Task A, read direction — corrects fix round 2): a
    // previously-bookmarked event the viewer can no longer VIEW (per the
    // SAME `assertViewable` rules, not the cheaper browse-discovery
    // predicate fix round 2 wrongly reused) must not surface here. The page
    // is fetched WITHOUT a visibility predicate, then run through
    // `EventAudienceGateService.filterViewable` — no `.andWhere` for
    // visibility at all anymore.
    it("filters the fetched page through the shared audience gate's filterViewable", async () => {
      const { service, events, audienceGate } = build();
      const fetched = [{ id: 'still-viewable' }, { id: 'no-longer-viewable' }];
      const qb = selectQbStub(fetched);
      events.createQueryBuilder.mockReturnValue(qb);
      audienceGate.filterViewable.mockResolvedValue([{ id: 'still-viewable' }]);

      const result = await service.listSaved('me', 0, 20);

      expect(audienceGate.filterViewable).toHaveBeenCalledWith(fetched, 'me');
      // The now-unviewable bookmark is dropped — a shorter-than-requested
      // page, by design (see the method's PAGINATION SHAPE NOTE).
      expect(result).toEqual([{ id: 'still-viewable' }]);
    });

    it('does not add any visibility predicate to the SQL query itself (filtering happens post-fetch)', async () => {
      const { service, events } = build();
      const qb = selectQbStub([]);
      events.createQueryBuilder.mockReturnValue(qb);

      await service.listSaved('me', 0, 20);

      // The one `andWhere` is the takedown (F3); the audience stays on the
      // fetched rows.
      expect(qb.andWhere).toHaveBeenCalledTimes(1);
      const [clause] = qb.andWhere.mock.calls[0] as [string];
      expect(clause).not.toContain('visibility');
    });

    // F3: a saved event a moderator hid or removed leaves the saved list, in
    // the query, so the page comes back full.
    it('drops a taken down saved event in the query', async () => {
      const { service, events } = build();
      const qb = selectQbStub([]);
      events.createQueryBuilder.mockReturnValue(qb);

      await service.listSaved('me', 0, 20);

      const [clause] = qb.andWhere.mock.calls[0] as [string];
      expect(clause).toContain(
        `NOT EXISTS (SELECT 1 FROM "content_moderation" "e_moderation" WHERE "e_moderation"."subject_type" = 'event'`,
      );
    });

    // F3: a draft reads as missing on the detail page to everyone but its
    // organizers, so the saved list drops it the same way.
    it('drops a saved draft for a viewer who does not organize it and keeps it for its host', async () => {
      const { service, events } = build();
      const someoneElsesDraft = {
        id: 'draft-elsewhere',
        hostId: 'host',
        status: 'draft',
      };
      const ownDraft = { id: 'draft-own', hostId: 'me', status: 'draft' };
      const published = {
        id: 'published-1',
        hostId: 'host',
        status: 'published',
      };
      events.createQueryBuilder.mockReturnValue(
        selectQbStub([someoneElsesDraft, ownDraft, published]),
      );

      const result = await service.listSaved('me', 0, 20);

      expect(result).toEqual([ownDraft, published]);
    });
  });

  describe('bookmarkedEventIds (batch)', () => {
    it('short-circuits an empty id list without querying', async () => {
      const { service, bookmarks } = build();

      await expect(service.bookmarkedEventIds('me', [])).resolves.toEqual(
        new Set(),
      );
      expect(bookmarks.find).not.toHaveBeenCalled();
    });

    it('resolves the whole page in one query, returning a set of bookmarked ids', async () => {
      const { service, bookmarks } = build();
      bookmarks.find.mockResolvedValue([{ eventId: 'e1' }, { eventId: 'e3' }]);

      const result = await service.bookmarkedEventIds('me', ['e1', 'e2', 'e3']);

      expect(bookmarks.find).toHaveBeenCalledTimes(1);
      expect(result).toEqual(new Set(['e1', 'e3']));
    });
  });

  describe('isBookmarked', () => {
    it('delegates to an existence check', async () => {
      const { service, bookmarks } = build();
      bookmarks.exists.mockResolvedValue(true);

      await expect(service.isBookmarked('me', 'event-1')).resolves.toBe(true);
      expect(bookmarks.exists).toHaveBeenCalledWith({
        where: { userId: 'me', eventId: 'event-1' },
      });
    });
  });
});
