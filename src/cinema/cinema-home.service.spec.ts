import { DataSource } from 'typeorm';
import {
  personaCreatorClearOfBlocksSql,
  titleVisibleThroughBlocksSql,
} from './cinema-block-sql';
import type { CinemaCardLoader } from './cinema-card-loader.service';
import {
  CINEMA_PERSONA_COLUMNS_SQL,
  type CinemaTitleCard,
} from './cinema-response';
import {
  CONTINUE_WATCHING_SQL,
  CinemaHomeService,
  HUB_VISIBLE_PICKS_SQL,
  HUB_VISIBLE_TITLE_IDS_SQL,
  HUB_WEEK_FOR_VIEWER_SQL,
  HUB_WEEK_SQL,
  MADE_HERE_MAKERS_SQL,
  MADE_HERE_SHELF_ENTRIES_SQL,
} from './cinema-home.service';
import { CinemaCollection } from './entities/cinema-collection.entity';

const NOW = new Date('2026-11-30T12:00:00Z');

function makeCard(id: string): CinemaTitleCard {
  return { id, slug: id, title: id } as CinemaTitleCard;
}

describe('CinemaHomeService', () => {
  let query: jest.Mock;
  let collectionFind: jest.Mock;
  let openCallFind: jest.Mock;
  let loadVisibleCardsByIds: jest.Mock;
  let loadLinkablePersonaRefs: jest.Mock;
  let loadCollectionCards: jest.Mock;
  let rowsBySql: Map<string, unknown[]>;
  let service: CinemaHomeService;

  beforeEach(() => {
    rowsBySql = new Map<string, unknown[]>([
      [HUB_WEEK_FOR_VIEWER_SQL, [{ week: '2026-11-30' }]],
    ]);
    query = jest.fn((sql: string) => Promise.resolve(rowsBySql.get(sql) ?? []));
    collectionFind = jest.fn().mockResolvedValue([]);
    openCallFind = jest.fn().mockResolvedValue([]);
    const dataSource = {
      query,
      getRepository: jest.fn((entity: unknown) => ({
        find: entity === CinemaCollection ? collectionFind : openCallFind,
      })),
    } as unknown as DataSource;
    // The loader answers a card for every id it is asked about, as the real
    // one does for ids that pass the visibility rule.
    loadVisibleCardsByIds = jest.fn((_viewerId: string, ids: string[]) =>
      Promise.resolve(new Map(ids.map((id) => [id, makeCard(id)]))),
    );
    loadLinkablePersonaRefs = jest.fn().mockResolvedValue(new Map());
    loadCollectionCards = jest.fn().mockResolvedValue([]);
    const cardLoader = {
      loadVisibleCardsByIds,
      loadLinkablePersonaRefs,
      loadCollectionCards,
    } as unknown as CinemaCardLoader;
    service = new CinemaHomeService(dataSource, cardLoader);
  });

  it('promotes the first visible pick to cover when the stored cover was taken down', async () => {
    // Stored positions 0 (taken down, absent from the visible query), 1, 2.
    rowsBySql.set(HUB_VISIBLE_PICKS_SQL, [
      {
        title_id: 'title-b',
        position: 1,
        note: null,
        curator_persona_id: null,
      },
      {
        title_id: 'title-c',
        position: 2,
        note: 'Why',
        curator_persona_id: null,
      },
    ]);
    const home = await service.getHome('viewer-1', NOW);
    expect(home.cover).toMatchObject({ position: 0, title: { id: 'title-b' } });
    expect(home.picks.map((pick) => pick.position)).toEqual([1]);
    expect(home.picks[0]).toMatchObject({
      title: { id: 'title-c' },
      note: 'Why',
    });
  });

  it('falls back to the latest past week and answers null weeks', async () => {
    expect(HUB_WEEK_FOR_VIEWER_SQL).toContain(
      '"pick"."week_starts_on" <= $1::date',
    );
    rowsBySql.set(HUB_WEEK_FOR_VIEWER_SQL, [{ week: null }]);
    const home = await service.getHome('viewer-1', NOW);
    expect(home.week).toBeNull();
    expect(home.cover).toBeNull();
    expect(home.picks).toEqual([]);
    expect(query).not.toHaveBeenCalledWith(
      HUB_VISIBLE_PICKS_SQL,
      expect.anything(),
    );
  });

  it('reads the week from the Monday of today in Lisbon', async () => {
    await service.getHome('viewer-1', new Date('2026-03-29T22:30:00Z'));
    expect(query).toHaveBeenCalledWith(HUB_WEEK_FOR_VIEWER_SQL, [
      '2026-03-23',
      'viewer-1',
    ]);
    query.mockClear();
    await service.getHome('viewer-1', new Date('2026-03-29T23:30:00Z'));
    expect(query).toHaveBeenCalledWith(HUB_WEEK_FOR_VIEWER_SQL, [
      '2026-03-30',
      'viewer-1',
    ]);
  });

  it('applies the Cinema block rule to every member read of the hub', () => {
    const titleRule = (viewerPlaceholder: string) =>
      titleVisibleThroughBlocksSql('title', viewerPlaceholder);
    const pickCuratorRule = (viewerPlaceholder: string) =>
      personaCreatorClearOfBlocksSql(
        '"pick"."curator_persona_id"',
        viewerPlaceholder,
      );
    expect(HUB_WEEK_FOR_VIEWER_SQL).toContain(titleRule('$2'));
    expect(HUB_WEEK_FOR_VIEWER_SQL).toContain(pickCuratorRule('$2'));
    expect(HUB_VISIBLE_PICKS_SQL).toContain(titleRule('$2'));
    expect(HUB_VISIBLE_PICKS_SQL).toContain(pickCuratorRule('$2'));
    expect(HUB_VISIBLE_TITLE_IDS_SQL).toContain(titleRule('$3'));
    expect(CONTINUE_WATCHING_SQL).toContain(titleRule('$1'));
    expect(MADE_HERE_SHELF_ENTRIES_SQL).toContain(titleRule('$3'));
    expect(MADE_HERE_MAKERS_SQL).toContain(titleRule('$2'));
    expect(MADE_HERE_MAKERS_SQL).toContain(
      personaCreatorClearOfBlocksSql('"persona"."id"', '$2'),
    );
    // The staff `isCurrent` read has no viewer and stays block free.
    expect(HUB_WEEK_SQL).not.toContain('"blocks"');
  });

  it('names the week and links only curator personas on picks', async () => {
    rowsBySql.set(HUB_VISIBLE_PICKS_SQL, [
      {
        title_id: 'title-a',
        position: 0,
        note: null,
        curator_persona_id: 'curator-1',
      },
    ]);
    loadLinkablePersonaRefs.mockResolvedValue(
      new Map([['curator-1', { id: 'curator-1', handle: 'ana' }]]),
    );
    const home = await service.getHome('viewer-1', NOW);
    expect(home.week).toEqual({ startsOn: '2026-11-30' });
    expect(loadLinkablePersonaRefs).toHaveBeenCalledWith(
      'viewer-1',
      ['curator-1'],
      { kind: 'curator' },
    );
    expect(home.cover?.curator).toMatchObject({ id: 'curator-1' });
  });

  it('caps every rail at 12 and open calls at 6, open only', async () => {
    await service.getHome('viewer-1', NOW);
    expect(query).toHaveBeenCalledWith(HUB_VISIBLE_TITLE_IDS_SQL, [
      null,
      12,
      'viewer-1',
    ]);
    expect(query).toHaveBeenCalledWith(HUB_VISIBLE_TITLE_IDS_SQL, [
      'short',
      12,
      'viewer-1',
    ]);
    expect(CONTINUE_WATCHING_SQL).toContain('LIMIT 12');
    expect(openCallFind).toHaveBeenCalledWith(
      expect.objectContaining({
        take: 6,
        order: { deadlineAt: 'ASC', id: 'ASC' },
        where: expect.objectContaining({ status: 'published' }) as unknown,
      }),
    );
    const whereClause = (
      openCallFind.mock.calls[0] as [{ where: { deadlineAt: unknown } }]
    )[0].where;
    expect(JSON.stringify(whereClause.deadlineAt)).toContain(
      '2026-11-30T12:00:00.000Z',
    );
  });

  it('orders new arrivals newest first and keeps them in query order', async () => {
    rowsBySql.set(HUB_VISIBLE_TITLE_IDS_SQL, [
      { id: 'new-2' },
      { id: 'new-1' },
    ]);
    expect(HUB_VISIBLE_TITLE_IDS_SQL).toContain(
      'ORDER BY "title"."published_at" DESC, "title"."id" ASC',
    );
    const home = await service.getHome('viewer-1', NOW);
    expect(home.newArrivals.map((card) => card.id)).toEqual(['new-2', 'new-1']);
  });

  it('leaves shorts shelves out of the hub collections', async () => {
    await service.getHome('viewer-1', NOW);
    expect(collectionFind).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { status: 'published', isShortsShelf: false },
        order: { position: 'ASC', id: 'ASC' },
      }),
    );
  });

  it('hides collections without a visible film and caps the rest at 12', async () => {
    const cards = [
      { id: 'empty', titleCount: 0 },
      ...Array.from({ length: 14 }, (_unused, index) => ({
        id: `full-${index}`,
        titleCount: 2,
      })),
    ];
    collectionFind.mockResolvedValue(cards);
    loadCollectionCards.mockResolvedValue(cards);
    const home = await service.getHome('viewer-1', NOW);
    expect(home.collections).toHaveLength(12);
    expect(home.collections.map((card) => card.id)).not.toContain('empty');
    expect(home.collections[0]).toMatchObject({ id: 'full-0' });
  });

  it('hydrates every title of the response in one card batch', async () => {
    rowsBySql.set(HUB_VISIBLE_PICKS_SQL, [
      { title_id: 'pick-1', position: 0, note: null, curator_persona_id: null },
    ]);
    await service.getHome('viewer-1', NOW);
    expect(loadVisibleCardsByIds).toHaveBeenCalledTimes(1);
  });

  it('lists unfinished visible titles in continue watching, newest first', async () => {
    expect(CONTINUE_WATCHING_SQL).toContain(
      'ORDER BY "progress"."updated_at" DESC, "progress"."title_id" ASC',
    );
    expect(CONTINUE_WATCHING_SQL).toContain(
      '"progress"."position_seconds" < "title"."duration_seconds" * 0.97',
    );
    rowsBySql.set(CONTINUE_WATCHING_SQL, [
      {
        title_id: 'title-a',
        position_seconds: 120,
        updated_at: new Date('2026-11-29T10:00:00Z'),
      },
      {
        title_id: 'title-b',
        position_seconds: 30,
        updated_at: new Date('2026-11-28T10:00:00Z'),
      },
    ]);
    const items = await service.loadContinueWatching('viewer-1', {});
    expect(items.map((item) => item.title.id)).toEqual(['title-a', 'title-b']);
    expect(items[0]).toMatchObject({
      positionSeconds: 120,
      updatedAt: '2026-11-29T10:00:00.000Z',
    });
    expect(query).toHaveBeenCalledWith(CONTINUE_WATCHING_SQL, [
      'viewer-1',
      null,
    ]);
  });

  it('filters continue watching to shorts for Made here', async () => {
    await service.loadContinueWatching('viewer-1', { kind: 'short' });
    expect(query).toHaveBeenCalledWith(CONTINUE_WATCHING_SQL, [
      'viewer-1',
      'short',
    ]);
  });

  it('renumbers visible picks from 0 for another service', async () => {
    rowsBySql.set(HUB_VISIBLE_PICKS_SQL, [
      {
        title_id: 'title-b',
        position: 3,
        note: null,
        curator_persona_id: null,
      },
      {
        title_id: 'title-c',
        position: 5,
        note: null,
        curator_persona_id: null,
      },
    ]);
    const picks = await service.loadVisiblePicks('viewer-1', '2026-11-23');
    expect(picks.map((pick) => pick.position)).toEqual([0, 1]);
    expect(query).toHaveBeenCalledWith(HUB_VISIBLE_PICKS_SQL, [
      '2026-11-23',
      'viewer-1',
    ]);
  });

  describe('getMadeHere', () => {
    it('lists shelves with at most 12 visible entries each, then makers', async () => {
      expect(MADE_HERE_SHELF_ENTRIES_SQL).toContain(
        '"ranked"."row_number" <= $2',
      );
      expect(MADE_HERE_MAKERS_SQL).toContain(
        'ORDER BY "latest"."latest_published_at" DESC, "persona"."id" ASC',
      );
      expect(MADE_HERE_MAKERS_SQL).toContain(CINEMA_PERSONA_COLUMNS_SQL);
      collectionFind.mockResolvedValue([{ id: 'shelf-1' }]);
      loadCollectionCards.mockResolvedValue([{ id: 'shelf-1', titleCount: 2 }]);
      rowsBySql.set(MADE_HERE_SHELF_ENTRIES_SQL, [
        { collection_id: 'shelf-1', title_id: 'short-1' },
        { collection_id: 'shelf-1', title_id: 'short-2' },
      ]);
      rowsBySql.set(MADE_HERE_MAKERS_SQL, [
        {
          id: 'persona-1',
          handle: 'rui',
          display_name: 'Rui',
          kind: 'filmmaker',
          avatar_url: null,
        },
      ]);
      const madeHere = await service.getMadeHere('viewer-1');
      expect(collectionFind).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { status: 'published', isShortsShelf: true },
        }),
      );
      expect(query).toHaveBeenCalledWith(MADE_HERE_SHELF_ENTRIES_SQL, [
        ['shelf-1'],
        12,
        'viewer-1',
      ]);
      expect(query).toHaveBeenCalledWith(MADE_HERE_MAKERS_SQL, [
        12,
        'viewer-1',
      ]);
      expect(madeHere.shelves[0]?.titles.map((card) => card.id)).toEqual([
        'short-1',
        'short-2',
      ]);
      expect(madeHere.makers).toEqual([
        expect.objectContaining({
          id: 'persona-1',
          handle: 'rui',
          name: 'Rui',
        }),
      ]);
    });

    it('leaves out a shelf with no short the viewer can see', async () => {
      collectionFind.mockResolvedValue([{ id: 'shelf-1' }, { id: 'shelf-2' }]);
      // `shelf-1` holds only shorts hidden from this viewer, so its
      // per-viewer count is 0.
      loadCollectionCards.mockResolvedValue([
        { id: 'shelf-1', titleCount: 0 },
        { id: 'shelf-2', titleCount: 1 },
      ]);
      const madeHere = await service.getMadeHere('viewer-1');
      expect(madeHere.shelves.map((shelf) => shelf.collection.id)).toEqual([
        'shelf-2',
      ]);
    });

    it('skips the entries query without shelves and reads shorts continue watching', async () => {
      const madeHere = await service.getMadeHere('viewer-1');
      expect(madeHere.shelves).toEqual([]);
      expect(query).not.toHaveBeenCalledWith(
        MADE_HERE_SHELF_ENTRIES_SQL,
        expect.anything(),
      );
      expect(query).toHaveBeenCalledWith(CONTINUE_WATCHING_SQL, [
        'viewer-1',
        'short',
      ]);
    });
  });
});
