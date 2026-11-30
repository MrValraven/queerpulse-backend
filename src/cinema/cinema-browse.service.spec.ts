import type { DataSource, Repository } from 'typeorm';
import {
  CinemaBrowseService,
  FACET_MADE_BY_SQL,
} from './cinema-browse.service';
import {
  personaCreatorClearOfBlocksSql,
  titleVisibleThroughBlocksSql,
} from './cinema-block-sql';
import type { CinemaCardLoader } from './cinema-card-loader.service';
import type { CinemaTitleCard } from './cinema-response';
import { listenablePersonaSql } from '../studio/studio-visibility';
import { visibleCinemaTitleSql } from './cinema-visibility';
import type { CinemaTitle } from './entities/cinema-title.entity';

// A Monday in Lisbon (UTC+0 in November).
const NOW = new Date('2026-11-30T12:00:00Z');

function card(id: string): CinemaTitleCard {
  return { id, slug: id } as CinemaTitleCard;
}

describe('CinemaBrowseService', () => {
  let dataSource: { query: jest.Mock<Promise<unknown>, [string, unknown[]]> };
  let titles: { findBy: jest.Mock };
  let cardLoader: { loadCards: jest.Mock };
  let service: CinemaBrowseService;

  function queryCall(index: number): [string, unknown[]] {
    const call = dataSource.query.mock.calls[index];
    expect(call).toBeDefined();
    return call as [string, unknown[]];
  }

  beforeEach(() => {
    dataSource = { query: jest.fn().mockResolvedValue([]) };
    titles = {
      findBy: jest
        .fn()
        .mockImplementation(() =>
          Promise.resolve([{ id: 't1' }, { id: 't2' }] as CinemaTitle[]),
        ),
    };
    cardLoader = {
      loadCards: jest
        .fn()
        .mockImplementation((_viewerId: string, loaded: CinemaTitle[]) =>
          Promise.resolve(loaded.map((title) => card(title.id))),
        ),
    };
    service = new CinemaBrowseService(
      dataSource as unknown as DataSource,
      titles as unknown as Repository<CinemaTitle>,
      cardLoader as unknown as CinemaCardLoader,
    );
  });

  it('defaults to page 1 of 24, curated, and answers the Paginated envelope', async () => {
    dataSource.query
      .mockResolvedValueOnce([{ id: 't2' }, { id: 't1' }])
      .mockResolvedValueOnce([{ total: 2 }]);
    await expect(service.listTitles('viewer-1', {}, NOW)).resolves.toEqual({
      items: [card('t2'), card('t1')],
      total: 2,
      page: 1,
      pageSize: 24,
    });
    expect(queryCall(0)[1]).toEqual(['viewer-1', '2026-11-30', 24, 0]);
    const listSql = queryCall(0)[0];
    expect(listSql).toContain(visibleCinemaTitleSql('title'));
    expect(listSql).toContain('"pick"."week_starts_on" <= $2::date');
    expect(listSql).toContain(
      personaCreatorClearOfBlocksSql('"pick"."curator_persona_id"', '$1'),
    );
    expect(listSql).toContain('LIMIT $3 OFFSET $4');
    expect(cardLoader.loadCards).toHaveBeenCalledWith('viewer-1', [
      { id: 't2' },
      { id: 't1' },
    ]);
  });

  it('passes the Lisbon week start of a Sunday late evening to the curated join', async () => {
    await service.listTitles('viewer-1', {}, new Date('2026-11-29T23:30:00Z'));
    expect(queryCall(0)[1][1]).toBe('2026-11-23');
  });

  it('filters titles hidden by the Cinema block rule inside the list and count queries', async () => {
    dataSource.query
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ total: 0 }]);
    await service.listTitles('viewer-1', { sort: 'newest' }, NOW);
    const [listSql, listParams] = queryCall(0);
    const [countSql, countParams] = queryCall(1);
    expect(listSql).toContain(titleVisibleThroughBlocksSql('title', '$1'));
    expect(countSql).toContain(titleVisibleThroughBlocksSql('title', '$1'));
    expect(listParams[0]).toBe('viewer-1');
    expect(countParams).toEqual(['viewer-1']);
  });

  it('numbers filters from 2, after the viewer, without the curated join on other sorts', async () => {
    dataSource.query
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ total: 0 }]);
    await expect(
      service.listTitles(
        'viewer-1',
        { sort: 'newest', format: ['essay'], page: 3, pageSize: 10 },
        NOW,
      ),
    ).resolves.toEqual({ items: [], total: 0, page: 3, pageSize: 10 });
    const [listSql, listParams] = queryCall(0);
    expect(listSql).not.toContain('pick_rank');
    expect(listSql).toContain('"title"."format" = ANY($2::varchar[])');
    expect(listParams).toEqual(['viewer-1', ['essay'], 10, 20]);
    expect(queryCall(1)[1]).toEqual(['viewer-1', ['essay']]);
    expect(titles.findBy).not.toHaveBeenCalled();
  });

  it('leaves out zero facets and maps tag groups', async () => {
    dataSource.query.mockImplementation((sql: string) =>
      Promise.resolve(
        sql === FACET_MADE_BY_SQL
          ? [
              { value: 'lesbian', count: 0 },
              { value: 'trans', count: 3 },
              { value: 'members', count: 2 },
            ]
          : [],
      ),
    );
    expect((await service.getFacets('viewer-1', 'short')).madeBy).toEqual([
      { value: 'trans', count: 3 },
      { value: 'members', count: 2 },
    ]);
    for (const call of dataSource.query.mock.calls) {
      expect(call[1]).toEqual(['short', 'viewer-1']);
      expect(call[0]).toContain(titleVisibleThroughBlocksSql('title', '$2'));
    }
  });

  it('sorts facets by count desc then value asc and scopes to every kind', async () => {
    dataSource.query
      .mockResolvedValueOnce([
        { value: 'hybrid', count: 2 },
        { value: 'essay', count: 2 },
        { value: 'narrative', count: 5 },
      ])
      .mockResolvedValue([]);
    const facets = await service.getFacets('viewer-1', undefined);
    expect(facets.formats).toEqual([
      { value: 'narrative', count: 5 },
      { value: 'essay', count: 2 },
      { value: 'hybrid', count: 2 },
    ]);
    expect(queryCall(0)[1]).toEqual([null, 'viewer-1']);
  });

  it('counts made-by tags through listenable personas only', () => {
    expect(FACET_MADE_BY_SQL).toContain(listenablePersonaSql('persona'));
    expect(FACET_MADE_BY_SQL).toContain(
      '"group_tag"."tag" = ANY("credit"."identity_tags")',
    );
    expect(FACET_MADE_BY_SQL).toContain(
      personaCreatorClearOfBlocksSql('"persona"."id"', '$2'),
    );
  });
});
