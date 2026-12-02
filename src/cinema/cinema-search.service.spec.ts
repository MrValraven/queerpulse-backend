import type { DataSource } from 'typeorm';
import {
  personaCreatorClearOfBlocksSql,
  titleVisibleThroughBlocksSql,
} from './cinema-block-sql';
import type { CinemaAccessService } from './cinema-access.service';
import {
  CINEMA_FILM_SEARCH_SQL,
  CinemaSearchService,
} from './cinema-search.service';
import { visibleCinemaTitleSql } from './cinema-visibility';

const VIEWER_ID = 'viewer-1';

describe('CinemaSearchService', () => {
  let dataSource: { query: jest.Mock<Promise<unknown>, [string, unknown[]]> };
  let access: { hasAccess: jest.Mock<Promise<boolean>, [string]> };
  let service: CinemaSearchService;

  beforeEach(() => {
    dataSource = {
      query: jest
        .fn<Promise<unknown>, [string, unknown[]]>()
        .mockResolvedValue([]),
    };
    access = {
      hasAccess: jest.fn<Promise<boolean>, [string]>().mockResolvedValue(true),
    };
    service = new CinemaSearchService(
      dataSource as unknown as DataSource,
      access as unknown as CinemaAccessService,
    );
  });

  it('answers [] and runs no query without a Cinema grant', async () => {
    access.hasAccess.mockResolvedValue(false);

    await expect(
      service.searchByText(VIEWER_ID, 'night', 7, 0),
    ).resolves.toEqual([]);
    expect(access.hasAccess).toHaveBeenCalledWith(VIEWER_ID);
    expect(dataSource.query).not.toHaveBeenCalled();
  });

  it('answers [] and runs no query for a blank query', async () => {
    await expect(service.searchByText(VIEWER_ID, '   ', 7, 0)).resolves.toEqual(
      [],
    );
    expect(dataSource.query).not.toHaveBeenCalled();
  });

  it('filters titles and director names through the block helpers with the viewer bound', () => {
    expect(CINEMA_FILM_SEARCH_SQL).toContain(visibleCinemaTitleSql('title'));
    expect(CINEMA_FILM_SEARCH_SQL).toContain(
      titleVisibleThroughBlocksSql('title', '$2'),
    );
    expect(CINEMA_FILM_SEARCH_SQL).toContain(
      personaCreatorClearOfBlocksSql('"director"."persona_id"', '$2'),
    );
    expect(CINEMA_FILM_SEARCH_SQL).toContain(
      personaCreatorClearOfBlocksSql('"search_name_credit"."persona_id"', '$2'),
    );
    expect(CINEMA_FILM_SEARCH_SQL).toContain(
      `"director"."role" IN ('director', 'co_director')`,
    );
  });

  it('keeps title, credit and director matches of an unlinked persona for a viewer blocked with its creator (SEC-133)', () => {
    const linkedOnlyClause = `"cinema_block_creator"."link_visibility" = 'linked'`;
    // Every block test in the search reads the linked-only persona rule, so
    // an unlinked director or credit never drops a match: the title gate,
    // the director names and the credit-name match each carry it.
    const blockTests = [
      titleVisibleThroughBlocksSql('title', '$2'),
      personaCreatorClearOfBlocksSql('"director"."persona_id"', '$2'),
      personaCreatorClearOfBlocksSql('"search_name_credit"."persona_id"', '$2'),
    ];
    for (const blockTest of blockTests) {
      expect(blockTest).toContain(linkedOnlyClause);
      expect(CINEMA_FILM_SEARCH_SQL).toContain(blockTest);
    }
  });

  it('matches wildcards literally and puts an exact title first', async () => {
    await service.searchByText(VIEWER_ID, '50%', 7, 14);

    expect(dataSource.query).toHaveBeenCalledWith(CINEMA_FILM_SEARCH_SQL, [
      '%50\\%%',
      VIEWER_ID,
      '50%',
      7,
      14,
    ]);
    expect(CINEMA_FILM_SEARCH_SQL).toContain(
      '(lower("title"."title") = lower($3)) DESC',
    );
  });

  it('maps rows to CinemaFilmSearchRow', async () => {
    dataSource.query.mockResolvedValue([
      {
        slug: 'night-swim',
        title: 'Night Swim',
        year: 2025,
        cover_image_url: 'https://images.example.com/a.jpg',
        director_names: ['Ana Lima', 'Rui Sá'],
      },
      {
        slug: 'no-credits',
        title: 'No Credits',
        year: null,
        cover_image_url: null,
        director_names: null,
      },
    ]);

    await expect(
      service.searchByText(VIEWER_ID, 'night', 7, 0),
    ).resolves.toEqual([
      {
        slug: 'night-swim',
        title: 'Night Swim',
        year: 2025,
        coverImageUrl: 'https://images.example.com/a.jpg',
        directorNames: ['Ana Lima', 'Rui Sá'],
      },
      {
        slug: 'no-credits',
        title: 'No Credits',
        year: null,
        coverImageUrl: null,
        directorNames: [],
      },
    ]);
  });
});
