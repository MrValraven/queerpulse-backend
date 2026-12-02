import { DataSource } from 'typeorm';
import {
  resetImageUrlBaseForTesting,
  setImageUrlBase,
} from '../common/image-url';
import { listenablePersonaSql } from '../studio/studio-visibility';
import {
  CARD_CAPTION_LANGUAGES_SQL,
  CARD_DIRECTORS_SQL,
  CARD_PROGRESS_SQL,
  CinemaCardLoader,
  COLLECTION_CURATORS_SQL,
  COLLECTION_VISIBLE_COUNTS_SQL,
  LINKABLE_PERSONAS_SQL,
} from './cinema-card-loader.service';
import {
  personaCreatorClearOfBlocksSql,
  TITLE_HIDDEN_BY_BLOCK_SQL,
  titleVisibleThroughBlocksSql,
} from './cinema-block-sql';
import { visibleCinemaTitleSql } from './cinema-visibility';
import type { CinemaCollection } from './entities/cinema-collection.entity';
import {
  CinemaTitle,
  TitleKind,
  TitleStatus,
} from './entities/cinema-title.entity';

function makeTitle(overrides: Partial<CinemaTitle> = {}): CinemaTitle {
  return {
    id: 't1',
    slug: 'film',
    kind: TitleKind.Film,
    title: 'Film',
    format: 'narrative',
    year: null,
    countries: [],
    moods: [],
    coverImageUrl: null,
    status: TitleStatus.Ready,
    durationSeconds: 600,
    publishedAt: new Date('2026-11-01T00:00:00Z'),
    createdAt: new Date('2026-10-01T00:00:00Z'),
    firstPublishedAt: null,
    ...overrides,
  } as CinemaTitle;
}

function makeCollection(
  overrides: Partial<CinemaCollection> = {},
): CinemaCollection {
  return {
    id: 'c1',
    slug: 'shelf',
    title: 'Shelf',
    tagline: null,
    coverImageUrl: null,
    isShortsShelf: false,
    publishedAt: new Date('2026-11-02T00:00:00Z'),
    createdAt: new Date('2026-11-01T00:00:00Z'),
    ...overrides,
  } as CinemaCollection;
}

describe('CinemaCardLoader', () => {
  let query: jest.Mock;
  let getMany: jest.Mock;
  let andWhere: jest.Mock;
  let where: jest.Mock;
  let loader: CinemaCardLoader;

  beforeEach(() => {
    setImageUrlBase('https://api.example');
    query = jest.fn().mockResolvedValue([]);
    getMany = jest.fn().mockResolvedValue([]);
    // The visibility rule and the block rule chain two `andWhere` calls.
    const chainedBuilder: { andWhere?: jest.Mock; getMany: jest.Mock } = {
      getMany,
    };
    andWhere = jest.fn().mockReturnValue(chainedBuilder);
    chainedBuilder.andWhere = andWhere;
    where = jest.fn().mockReturnValue({ andWhere });
    const dataSource = {
      query,
      getRepository: jest.fn().mockReturnValue({
        createQueryBuilder: jest.fn().mockReturnValue({ where }),
      }),
    } as unknown as DataSource;
    loader = new CinemaCardLoader(dataSource);
  });

  afterEach(() => {
    resetImageUrlBaseForTesting();
  });

  it('links a director only while the persona is listenable', () => {
    expect(CARD_DIRECTORS_SQL).toContain(
      `CASE WHEN "persona"."id" IS NOT NULL AND ${listenablePersonaSql('persona')}`,
    );
  });

  it('keeps array and uuid parameters free of text[] casts', () => {
    for (const sql of [
      CARD_DIRECTORS_SQL,
      CARD_CAPTION_LANGUAGES_SQL,
      CARD_PROGRESS_SQL,
      COLLECTION_VISIBLE_COUNTS_SQL,
      COLLECTION_CURATORS_SQL,
      LINKABLE_PERSONAS_SQL,
    ]) {
      expect(sql).not.toContain('text[]');
    }
  });

  it('shows a failing director persona as a plain name', async () => {
    query
      .mockResolvedValueOnce([
        {
          title_id: 't1',
          display_name: 'Ana',
          position: 0,
          persona_id: null,
          handle: 'ana',
          persona_display_name: 'Ana Persona',
          persona_kind: 'filmmaker',
          avatar_url: null,
        },
      ])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    const [card] = await loader.loadCards('viewer-1', [
      makeTitle({ id: 't1' }),
    ]);
    expect(card!.directors).toEqual([{ name: 'Ana', persona: null }]);
  });

  it('links a listenable director persona', async () => {
    query
      .mockResolvedValueOnce([
        {
          title_id: 't1',
          display_name: 'Ana',
          position: 0,
          persona_id: 'p1',
          handle: 'ana',
          persona_display_name: 'Ana Persona',
          persona_kind: 'filmmaker',
          avatar_url: null,
        },
      ])
      .mockResolvedValueOnce([{ title_id: 't1', languages: ['en', 'pt'] }])
      .mockResolvedValueOnce([{ title_id: 't1', position_seconds: 100 }]);
    const [card] = await loader.loadCards('viewer-1', [
      makeTitle({ id: 't1' }),
    ]);
    expect(card!.directors[0]!.persona).toMatchObject({
      id: 'p1',
      handle: 'ana',
      name: 'Ana Persona',
    });
    expect(card!.captionLanguages).toEqual(['en', 'pt']);
    expect(card!.myProgress).toEqual({ positionSeconds: 100, finished: false });
  });

  it('drops ids that fail the visibility rule', async () => {
    getMany.mockResolvedValue([makeTitle({ id: 't1' })]);
    const cards = await loader.loadVisibleCardsByIds('viewer-1', ['t1', 't2']);
    expect([...cards.keys()]).toEqual(['t1']);
    expect(andWhere).toHaveBeenCalledWith(visibleCinemaTitleSql('title'));
  });

  it('applies the Cinema block rule to visible cards by id', async () => {
    getMany.mockResolvedValue([makeTitle({ id: 't1' })]);
    await loader.loadVisibleCardsByIds('viewer-1', ['t1']);
    expect(andWhere).toHaveBeenCalledWith(
      titleVisibleThroughBlocksSql('title', ':cinemaBlockViewerId'),
      { cinemaBlockViewerId: 'viewer-1' },
    );
  });

  it('reads one title hidden by a block', async () => {
    query.mockResolvedValueOnce([{ is_hidden: true }]);
    await expect(loader.isTitleHiddenByBlock('viewer-1', 't1')).resolves.toBe(
      true,
    );
    expect(query).toHaveBeenCalledWith(TITLE_HIDDEN_BY_BLOCK_SQL, [
      't1',
      'viewer-1',
    ]);
    query.mockResolvedValueOnce([{ is_hidden: false }]);
    await expect(loader.isTitleHiddenByBlock('viewer-1', 't1')).resolves.toBe(
      false,
    );
  });

  it('runs three queries for a batch of 24 cards', async () => {
    const titles = Array.from({ length: 24 }, (_, index) =>
      makeTitle({ id: `t${index}` }),
    );
    const cards = await loader.loadCards('viewer-1', titles);
    expect(cards).toHaveLength(24);
    expect(cards.map((card) => card.id)).toEqual(
      titles.map((title) => title.id),
    );
    expect(query).toHaveBeenCalledTimes(3);
  });

  it('counts only visible entries in a collection card and leaves out failing curators', async () => {
    query
      .mockResolvedValueOnce([{ collection_id: 'c1', title_count: 2 }])
      .mockResolvedValueOnce([
        {
          collection_id: 'c1',
          role: 'lead',
          id: 'p1',
          handle: 'cur',
          display_name: 'Cur',
          kind: 'curator',
          avatar_url: null,
        },
      ]);
    const cards = await loader.loadCollectionCards('viewer-1', [
      makeCollection({ id: 'c1' }),
      makeCollection({ id: 'c2', slug: 'other' }),
    ]);
    expect(cards[0]).toMatchObject({
      titleCount: 2,
      curators: [{ role: 'lead', persona: { id: 'p1', name: 'Cur' } }],
    });
    expect(cards[1]).toMatchObject({ titleCount: 0, curators: [] });
    expect(COLLECTION_VISIBLE_COUNTS_SQL).toContain(
      visibleCinemaTitleSql('title'),
    );
    expect(COLLECTION_VISIBLE_COUNTS_SQL).toContain(
      titleVisibleThroughBlocksSql('title', '$2'),
    );
    expect(COLLECTION_CURATORS_SQL).toContain(listenablePersonaSql('persona'));
    expect(COLLECTION_CURATORS_SQL).toContain(`"persona"."kind"::text = $2`);
    expect(COLLECTION_CURATORS_SQL).toContain(
      personaCreatorClearOfBlocksSql('"persona"."id"', '$3'),
    );
    expect(query).toHaveBeenNthCalledWith(1, COLLECTION_VISIBLE_COUNTS_SQL, [
      ['c1', 'c2'],
      'viewer-1',
    ]);
    expect(query).toHaveBeenNthCalledWith(2, COLLECTION_CURATORS_SQL, [
      ['c1', 'c2'],
      'curator',
      'viewer-1',
    ]);
  });

  it('filters linkable persona refs by kind', async () => {
    query.mockResolvedValueOnce([
      {
        id: 'p1',
        handle: 'ana',
        display_name: 'Ana',
        kind: 'filmmaker',
        avatar_url: null,
      },
    ]);
    const refs = await loader.loadLinkablePersonaRefs(
      'viewer-1',
      ['p1', 'p1'],
      { kind: 'filmmaker' },
    );
    expect(refs.get('p1')?.name).toBe('Ana');
    expect(query).toHaveBeenCalledWith(LINKABLE_PERSONAS_SQL, [
      ['p1'],
      'filmmaker',
      'viewer-1',
    ]);
    expect(LINKABLE_PERSONAS_SQL).toContain(
      personaCreatorClearOfBlocksSql('"persona"."id"', '$3'),
    );
  });

  it('orders ready caption tracks by language, label and id', async () => {
    query.mockResolvedValueOnce([
      {
        id: 'k1',
        title_id: 't1',
        language: 'en',
        label: 'English',
        is_closed_captions: false,
      },
    ]);
    const tracks = await loader.loadReadyCaptionTracks(['t1']);
    expect(tracks.get('t1')).toEqual([
      { id: 'k1', language: 'en', label: 'English', isClosedCaptions: false },
    ]);
  });

  it('returns empty results without querying for empty input', async () => {
    expect(await loader.loadCards('viewer-1', [])).toEqual([]);
    expect((await loader.loadVisibleCardsByIds('viewer-1', [])).size).toBe(0);
    expect((await loader.loadLinkablePersonaRefs('viewer-1', [])).size).toBe(0);
    expect(await loader.loadCollectionCards('viewer-1', [])).toEqual([]);
    expect((await loader.loadReadyCaptionTracks([])).size).toBe(0);
    expect(query).not.toHaveBeenCalled();
  });
});
