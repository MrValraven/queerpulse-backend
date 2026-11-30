import { DataSource } from 'typeorm';
import {
  personaCreatorBlockedSql,
  titleVisibleThroughBlocksSql,
} from './cinema-block-sql';
import type { CinemaCardLoader } from './cinema-card-loader.service';
import {
  CinemaCollectionsReadService,
  COLLECTION_VISIBLE_ENTRIES_SQL,
} from './cinema-collections-read.service';
import type { CinemaTitleCard } from './cinema-response';
import { CinemaCollection } from './entities/cinema-collection.entity';
import { CinemaOpenCall } from './entities/cinema-open-call.entity';

const NOW = new Date('2026-11-30T12:00:00Z');

function makeCall(
  id: string,
  deadlineAt: string,
  overrides: Partial<CinemaOpenCall> = {},
): CinemaOpenCall {
  return {
    id,
    slug: id,
    title: id,
    callType: 'commission',
    brief: 'Brief',
    details: [],
    deadlineAt: new Date(deadlineAt),
    status: 'published',
    publishedAt: new Date('2026-11-01T00:00:00Z'),
    createdAt: new Date('2026-10-01T00:00:00Z'),
    ...overrides,
  } as CinemaOpenCall;
}

describe('CinemaCollectionsReadService', () => {
  let query: jest.Mock;
  let collectionFindOne: jest.Mock;
  let collectionFind: jest.Mock;
  let openCallFind: jest.Mock;
  let openCallFindOne: jest.Mock;
  let loadVisibleCardsByIds: jest.Mock;
  let loadLinkablePersonaRefs: jest.Mock;
  let loadCollectionCards: jest.Mock;
  let service: CinemaCollectionsReadService;

  beforeEach(() => {
    query = jest.fn().mockResolvedValue([]);
    collectionFindOne = jest.fn().mockResolvedValue(null);
    collectionFind = jest.fn().mockResolvedValue([]);
    openCallFind = jest.fn().mockResolvedValue([]);
    openCallFindOne = jest.fn().mockResolvedValue(null);
    const dataSource = {
      query,
      getRepository: jest.fn((entity: unknown) =>
        entity === CinemaCollection
          ? { find: collectionFind, findOne: collectionFindOne }
          : { find: openCallFind, findOne: openCallFindOne },
      ),
    } as unknown as DataSource;
    loadVisibleCardsByIds = jest.fn().mockResolvedValue(new Map());
    loadLinkablePersonaRefs = jest.fn().mockResolvedValue(new Map());
    loadCollectionCards = jest.fn().mockResolvedValue([]);
    service = new CinemaCollectionsReadService(dataSource, {
      loadVisibleCardsByIds,
      loadLinkablePersonaRefs,
      loadCollectionCards,
    } as unknown as CinemaCardLoader);
  });

  it('lists published collections by position, shorts shelves included', async () => {
    collectionFind.mockResolvedValue([{ id: 'c1' }]);
    loadCollectionCards.mockResolvedValue([{ id: 'c1', titleCount: 2 }]);
    await expect(service.listCollections('viewer-1')).resolves.toEqual([
      { id: 'c1', titleCount: 2 },
    ]);
    expect(collectionFind).toHaveBeenCalledWith({
      where: { status: 'published' },
      order: { position: 'ASC', id: 'ASC' },
    });
    // Counts and curators are read for this viewer (Cinema block rule).
    expect(loadCollectionCards).toHaveBeenCalledWith('viewer-1', [
      { id: 'c1' },
    ]);
  });

  it('hides a collection whose films are all unavailable from the index', async () => {
    collectionFind.mockResolvedValue([{ id: 'c1' }, { id: 'c2' }]);
    loadCollectionCards.mockResolvedValue([
      { id: 'c1', titleCount: 0 },
      { id: 'c2', titleCount: 1 },
    ]);
    const cards = await service.listCollections('viewer-1');
    expect(cards.map((card) => card.id)).toEqual(['c2']);
  });

  it('answers 404 cinema_collection_not_found for a collection with no visible film', async () => {
    collectionFindOne.mockResolvedValue({ id: 'c1', slug: 'late-shows' });
    query.mockResolvedValue([]);
    await expect(
      service.getCollection('viewer-1', 'late-shows'),
    ).rejects.toMatchObject({
      response: { code: 'cinema_collection_not_found', statusCode: 404 },
    });
  });

  it('answers 404 cinema_collection_not_found for a draft collection', async () => {
    await expect(
      service.getCollection('viewer-1', 'Late-Shows'),
    ).rejects.toMatchObject({
      response: { code: 'cinema_collection_not_found', statusCode: 404 },
    });
    expect(collectionFindOne).toHaveBeenCalledWith({
      where: { slug: 'late-shows', status: 'published' },
    });
  });

  it('drops collection entries that fail the visibility rule', async () => {
    expect(COLLECTION_VISIBLE_ENTRIES_SQL).toContain(
      '"title"."status" = \'ready\'',
    );
    collectionFindOne.mockResolvedValue({
      id: 'c1',
      slug: 'late-shows',
      essay: 'Essay',
    });
    loadCollectionCards.mockResolvedValue([{ id: 'c1', slug: 'late-shows' }]);
    query.mockResolvedValue([
      {
        title_id: 'a',
        position: 0,
        why_note: 'Why a',
        why_curator_persona_id: 'p1',
      },
      {
        title_id: 'gone',
        position: 1,
        why_note: null,
        why_curator_persona_id: null,
      },
      {
        title_id: 'b',
        position: 4,
        why_note: null,
        why_curator_persona_id: 'p2',
      },
    ]);
    // `gone` fails the visibility rule in the loader, so it has no card.
    loadVisibleCardsByIds.mockResolvedValue(
      new Map([
        ['a', { id: 'a' } as CinemaTitleCard],
        ['b', { id: 'b' } as CinemaTitleCard],
      ]),
    );
    loadLinkablePersonaRefs.mockResolvedValue(
      new Map([['p1', { id: 'p1', handle: 'ana' }]]),
    );
    const collection = await service.getCollection('viewer-1', 'late-shows');
    expect(collection.essay).toBe('Essay');
    expect(collection.entries).toEqual([
      {
        title: { id: 'a' },
        position: 0,
        whyNote: 'Why a',
        whyCurator: { id: 'p1', handle: 'ana' },
      },
      { title: { id: 'b' }, position: 4, whyNote: null, whyCurator: null },
    ]);
    expect(query).toHaveBeenCalledWith(COLLECTION_VISIBLE_ENTRIES_SQL, [
      'c1',
      'viewer-1',
    ]);
    expect(COLLECTION_VISIBLE_ENTRIES_SQL).toContain(
      titleVisibleThroughBlocksSql('title', '$2'),
    );
    // A blocked "why" curator is dropped together with the note.
    const whyCuratorBlocked = personaCreatorBlockedSql(
      '"entry"."why_curator_persona_id"',
      '$2',
    );
    expect(COLLECTION_VISIBLE_ENTRIES_SQL).toContain(
      `CASE WHEN ${whyCuratorBlocked} THEN NULL ELSE "entry"."why_note" END AS "why_note"`,
    );
    expect(COLLECTION_VISIBLE_ENTRIES_SQL).toContain(
      `CASE WHEN ${whyCuratorBlocked} THEN NULL ELSE "entry"."why_curator_persona_id" END AS "why_curator_persona_id"`,
    );
    // A "why" curator whose creator is blocked is left out by the loader,
    // which reads the refs for this viewer.
    expect(loadLinkablePersonaRefs).toHaveBeenCalledWith('viewer-1', [
      'p1',
      'p2',
    ]);
    expect(loadCollectionCards).toHaveBeenCalledWith('viewer-1', [
      expect.objectContaining({ id: 'c1' }),
    ]);
  });

  it('orders open calls open first by deadline asc, then closed by deadline desc', async () => {
    openCallFind.mockResolvedValue([
      makeCall('closed-old', '2026-09-01T00:00:00Z'),
      makeCall('open-late', '2026-12-20T00:00:00Z'),
      makeCall('closed-new', '2026-11-01T00:00:00Z'),
      makeCall('open-soon', '2026-12-05T00:00:00Z'),
    ]);
    const calls = await service.listOpenCalls(NOW);
    expect(calls.map((call) => call.id)).toEqual([
      'open-soon',
      'open-late',
      'closed-new',
      'closed-old',
    ]);
    expect(calls.map((call) => call.isOpen)).toEqual([
      true,
      true,
      false,
      false,
    ]);
    expect(openCallFind).toHaveBeenCalledWith({
      where: { status: 'published' },
    });
  });

  it('answers 404 cinema_open_call_not_found for a missing or draft open call', async () => {
    await expect(service.getOpenCall('Nope', NOW)).rejects.toMatchObject({
      response: { code: 'cinema_open_call_not_found', statusCode: 404 },
    });
    expect(openCallFindOne).toHaveBeenCalledWith({
      where: { slug: 'nope', status: 'published' },
    });
  });

  it('reads an open call as closed once its deadline passed', async () => {
    openCallFindOne.mockResolvedValue(
      makeCall('call-1', '2026-11-01T00:00:00Z'),
    );
    await expect(service.getOpenCall('call-1', NOW)).resolves.toMatchObject({
      id: 'call-1',
      isOpen: false,
    });
  });
});
