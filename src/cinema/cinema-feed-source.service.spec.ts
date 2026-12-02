import type { DataSource } from 'typeorm';
import type { CinemaAccessService } from './cinema-access.service';
import { titleVisibleThroughBlocksSql } from './cinema-block-sql';
import type { CinemaCardLoader } from './cinema-card-loader.service';
import {
  CINEMA_NEW_FILM_GROUPS_SQL,
  CinemaFeedSourceService,
} from './cinema-feed-source.service';
import type { CinemaTitleCard } from './cinema-response';
import { visibleCinemaTitleSql } from './cinema-visibility';
import { CINEMA_HUB_TIMEZONE } from './cinema.constants';

const VIEWER_ID = '11111111-1111-4111-8111-111111111111';
const CURSOR_ID = '22222222-2222-4222-8222-222222222222';
const ANCHOR = new Date('2026-12-02T10:00:00.000Z');
const CURSOR_AT = new Date('2026-12-01T09:30:00.000Z');
const GROUP_AT = new Date('2026-12-02T08:15:00.000Z');

describe('CinemaFeedSourceService', () => {
  let query: jest.Mock;
  let hasAccess: jest.Mock;
  let loadVisibleCardsByIds: jest.Mock;
  let service: CinemaFeedSourceService;

  beforeEach(() => {
    query = jest.fn().mockResolvedValue([]);
    hasAccess = jest.fn().mockResolvedValue(true);
    loadVisibleCardsByIds = jest.fn().mockResolvedValue(new Map());
    service = new CinemaFeedSourceService(
      { query } as unknown as DataSource,
      { hasAccess } as unknown as CinemaAccessService,
      { loadVisibleCardsByIds } as unknown as CinemaCardLoader,
    );
  });

  it('answers [] without a grant', async () => {
    hasAccess.mockResolvedValue(false);
    await expect(
      service.newFilmGroups(VIEWER_ID, { limit: 31 }),
    ).resolves.toEqual([]);
    expect(hasAccess).toHaveBeenCalledWith(VIEWER_ID);
    expect(query).not.toHaveBeenCalled();
  });

  it('computes the day group after the visibility and block rules', () => {
    const filmCte = CINEMA_NEW_FILM_GROUPS_SQL.split('"day_group"')[0];
    expect(filmCte).toContain(visibleCinemaTitleSql('title'));
    expect(filmCte).toContain(titleVisibleThroughBlocksSql('title', '$1'));
    expect(CINEMA_NEW_FILM_GROUPS_SQL).toContain(
      `AT TIME ZONE '${CINEMA_HUB_TIMEZONE}'`,
    );
    expect(CINEMA_NEW_FILM_GROUPS_SQL).toContain('[1:$6]');
  });

  it('keeps the New on Cinema card for a film by an unlinked director blocked with the viewer (SEC-133)', () => {
    const filmCte = CINEMA_NEW_FILM_GROUPS_SQL.split('"day_group"')[0];
    // The director block test counts for a linked persona only, so an
    // unlinked director's film stays in the feed group for every viewer.
    expect(filmCte).toContain(
      `"cinema_block_creator"."link_visibility" = 'linked'`,
    );
  });

  it('passes the window ceiling, the cursor and the six-film cap', async () => {
    await service.newFilmGroups(VIEWER_ID, {
      limit: 31,
      createdAtAtMost: ANCHOR,
      cursor: { createdAt: CURSOR_AT, id: CURSOR_ID },
    });
    expect(query).toHaveBeenCalledWith(CINEMA_NEW_FILM_GROUPS_SQL, [
      VIEWER_ID,
      ANCHOR,
      CURSOR_AT,
      CURSOR_ID,
      31,
      6,
    ]);
  });

  it('passes null for an absent ceiling and cursor', async () => {
    await service.newFilmGroups(VIEWER_ID, { limit: 31, cursor: null });
    expect(query).toHaveBeenCalledWith(CINEMA_NEW_FILM_GROUPS_SQL, [
      VIEWER_ID,
      null,
      null,
      null,
      31,
      6,
    ]);
  });

  it('maps rows to groups', async () => {
    query.mockResolvedValue([
      {
        lisbon_day: '2026-12-02',
        group_at: GROUP_AT,
        title_ids: ['t3', 't2', 't1'],
        film_count: 3,
      },
      {
        lisbon_day: '2026-12-01',
        group_at: '2026-12-01T20:00:00.000Z',
        title_ids: ['t0'],
        film_count: 1,
      },
    ]);
    await expect(
      service.newFilmGroups(VIEWER_ID, { limit: 31 }),
    ).resolves.toEqual([
      {
        lisbonDay: '2026-12-02',
        groupAt: GROUP_AT,
        titleIds: ['t3', 't2', 't1'],
        filmCount: 3,
      },
      {
        lisbonDay: '2026-12-01',
        groupAt: new Date('2026-12-01T20:00:00.000Z'),
        titleIds: ['t0'],
        filmCount: 1,
      },
    ]);
  });

  it('loads film cards through the visible-card loader', async () => {
    const cards = new Map<string, CinemaTitleCard>([
      ['t1', { id: 't1' } as CinemaTitleCard],
    ]);
    loadVisibleCardsByIds.mockResolvedValue(cards);
    await expect(service.loadFilmCards(VIEWER_ID, ['t1', 't2'])).resolves.toBe(
      cards,
    );
    expect(loadVisibleCardsByIds).toHaveBeenCalledWith(VIEWER_ID, ['t1', 't2']);
  });
});
