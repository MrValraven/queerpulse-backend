import { DataSource } from 'typeorm';
import {
  personaCreatorClearOfBlocksSql,
  titleVisibleThroughBlocksSql,
} from './cinema-block-sql';
import type { CinemaCardLoader } from './cinema-card-loader.service';
import {
  CinemaPeopleService,
  CURATOR_COLLECTION_IDS_SQL,
  CURATOR_PERSONA_SQL,
  CURATOR_PICKS_SQL,
  FILMMAKER_PERSONA_SQL,
  FILMOGRAPHY_SQL,
} from './cinema-people.service';
import type { CinemaTitleCard } from './cinema-response';
import { CinemaCollection } from './entities/cinema-collection.entity';

// A Monday in Lisbon.
const NOW = new Date('2026-11-30T12:00:00Z');

const PERSONA_ROW = {
  id: 'persona-1',
  handle: 'ana',
  display_name: 'Ana',
  kind: 'filmmaker',
  avatar_url: null,
  bio: 'Bio',
  cover_url: null,
};

describe('CinemaPeopleService', () => {
  let query: jest.Mock;
  let collectionFind: jest.Mock;
  let rowsBySql: Map<string, unknown[]>;
  let loadVisibleCardsByIds: jest.Mock;
  let loadCollectionCards: jest.Mock;
  let service: CinemaPeopleService;

  beforeEach(() => {
    rowsBySql = new Map();
    query = jest.fn((sql: string) => Promise.resolve(rowsBySql.get(sql) ?? []));
    collectionFind = jest.fn().mockResolvedValue([]);
    const dataSource = {
      query,
      getRepository: jest.fn((entity: unknown) => {
        expect(entity).toBe(CinemaCollection);
        return { find: collectionFind };
      }),
    } as unknown as DataSource;
    loadVisibleCardsByIds = jest.fn((_viewerId: string, ids: string[]) =>
      Promise.resolve(
        new Map(ids.map((id) => [id, { id } as CinemaTitleCard])),
      ),
    );
    loadCollectionCards = jest.fn().mockResolvedValue([]);
    service = new CinemaPeopleService(dataSource, {
      loadVisibleCardsByIds,
      loadCollectionCards,
    } as unknown as CinemaCardLoader);
  });

  describe('getFilmmaker', () => {
    it('opens a filmmaker page for a director credit on a visible title of a persona of another kind', async () => {
      // The persona is a curator by kind; the SQL admits it through the
      // director credit on a visible title.
      expect(FILMMAKER_PERSONA_SQL).toContain('"persona"."kind"::text = $2');
      expect(FILMMAKER_PERSONA_SQL).toContain(
        `"credit"."role" IN ('director', 'co_director')`,
      );
      expect(FILMMAKER_PERSONA_SQL).toContain('"title"."removed_at" IS NULL');
      expect(FILMMAKER_PERSONA_SQL).toContain(
        'lower("persona"."handle") = lower($1)',
      );
      rowsBySql.set(FILMMAKER_PERSONA_SQL, [
        { ...PERSONA_ROW, kind: 'curator' },
      ]);
      rowsBySql.set(FILMOGRAPHY_SQL, [
        { title_id: 'film-1', roles: ['director'] },
      ]);
      const filmmaker = await service.getFilmmaker('viewer-1', 'ANA');
      expect(query).toHaveBeenCalledWith(FILMMAKER_PERSONA_SQL, [
        'ANA',
        'filmmaker',
        'viewer-1',
      ]);
      expect(query).toHaveBeenCalledWith(FILMOGRAPHY_SQL, [
        'persona-1',
        'viewer-1',
      ]);
      expect(filmmaker.persona).toMatchObject({
        id: 'persona-1',
        handle: 'ana',
      });
      expect(filmmaker.filmography).toHaveLength(1);
    });

    it('answers 404 cinema_filmmaker_not_found once the persona stops being listenable', async () => {
      expect(FILMMAKER_PERSONA_SQL).toContain('"studio_persona_moderation"');
      await expect(
        service.getFilmmaker('viewer-1', 'ana'),
      ).rejects.toMatchObject({
        response: { code: 'cinema_filmmaker_not_found', statusCode: 404 },
      });
    });

    it('lists roles in vocabulary order and orders the filmography newest year first', async () => {
      expect(FILMOGRAPHY_SQL).toContain(
        'ORDER BY "title"."year" DESC NULLS LAST, "title"."published_at" DESC, "title"."id" ASC',
      );
      rowsBySql.set(FILMMAKER_PERSONA_SQL, [PERSONA_ROW]);
      rowsBySql.set(FILMOGRAPHY_SQL, [
        { title_id: 'film-new', roles: ['editor', 'director', 'writer'] },
        { title_id: 'film-old', roles: ['cast'] },
      ]);
      const filmmaker = await service.getFilmmaker('viewer-1', 'ana');
      expect(filmmaker.filmography.map((entry) => entry.title.id)).toEqual([
        'film-new',
        'film-old',
      ]);
      expect(filmmaker.filmography[0]?.roles).toEqual([
        'director',
        'writer',
        'editor',
      ]);
    });

    it('drops filmography titles that fail the visibility rule', async () => {
      rowsBySql.set(FILMMAKER_PERSONA_SQL, [PERSONA_ROW]);
      rowsBySql.set(FILMOGRAPHY_SQL, [
        { title_id: 'film-1', roles: ['director'] },
        { title_id: 'taken-down', roles: ['director'] },
      ]);
      loadVisibleCardsByIds.mockResolvedValue(
        new Map([['film-1', { id: 'film-1' } as CinemaTitleCard]]),
      );
      const filmmaker = await service.getFilmmaker('viewer-1', 'ana');
      expect(filmmaker.filmography.map((entry) => entry.title.id)).toEqual([
        'film-1',
      ]);
    });

    it('never sets a city', async () => {
      rowsBySql.set(FILMMAKER_PERSONA_SQL, [PERSONA_ROW]);
      const filmmaker = await service.getFilmmaker('viewer-1', 'ana');
      expect(filmmaker.persona.city).toBeNull();
    });

    it('answers a linked persona whose creator is blocked with the viewer as unknown', async () => {
      expect(FILMMAKER_PERSONA_SQL).toContain(
        personaCreatorClearOfBlocksSql('"persona"."id"', '$3'),
      );
      expect(FILMMAKER_PERSONA_SQL).toContain(
        titleVisibleThroughBlocksSql('title', '$3'),
      );
      expect(FILMOGRAPHY_SQL).toContain(
        titleVisibleThroughBlocksSql('title', '$2'),
      );
      // The block predicate leaves the persona query empty, which answers
      // exactly as an unknown handle.
      await expect(
        service.getFilmmaker('viewer-1', 'ana'),
      ).rejects.toMatchObject({
        response: { code: 'cinema_filmmaker_not_found', statusCode: 404 },
      });
    });

    it('keeps the page of an unlinked persona whose creator is blocked with the viewer (SEC-133)', async () => {
      const linkedOnlyClause = `"cinema_block_creator"."link_visibility" = 'linked'`;
      // The persona gate and both title gates consult a creator block only
      // for a linked persona, so an unlinked filmmaker answers every viewer
      // the same and the page never turns into an ownership test.
      expect(FILMMAKER_PERSONA_SQL).toContain(linkedOnlyClause);
      expect(FILMOGRAPHY_SQL).toContain(linkedOnlyClause);
      rowsBySql.set(FILMMAKER_PERSONA_SQL, [PERSONA_ROW]);
      const filmmaker = await service.getFilmmaker('viewer-1', 'ana');
      expect(filmmaker.persona.handle).toBe('ana');
    });
  });

  describe('getCurator', () => {
    it('answers 404 cinema_curator_not_found for a non-curator persona', async () => {
      expect(CURATOR_PERSONA_SQL).toContain('"persona"."kind"::text = $2');
      await expect(
        service.getCurator('viewer-1', 'ana', NOW),
      ).rejects.toMatchObject({
        response: { code: 'cinema_curator_not_found', statusCode: 404 },
      });
      expect(query).toHaveBeenCalledWith(CURATOR_PERSONA_SQL, [
        'ana',
        'curator',
        'viewer-1',
      ]);
    });

    it('answers a linked curator whose creator is blocked with the viewer as unknown', () => {
      expect(CURATOR_PERSONA_SQL).toContain(
        personaCreatorClearOfBlocksSql('"persona"."id"', '$3'),
      );
      expect(CURATOR_PERSONA_SQL).toContain(
        `"cinema_block_creator"."link_visibility" = 'linked'`,
      );
      expect(CURATOR_PICKS_SQL).toContain(
        titleVisibleThroughBlocksSql('title', '$4'),
      );
    });

    it('lists only current and past picks on a curator page', async () => {
      expect(CURATOR_PICKS_SQL).toContain(
        '"pick"."week_starts_on" <= $2::date',
      );
      expect(CURATOR_PICKS_SQL).toContain(
        'ORDER BY "pick"."week_starts_on" DESC, "pick"."position" ASC',
      );
      rowsBySql.set(CURATOR_PERSONA_SQL, [{ ...PERSONA_ROW, kind: 'curator' }]);
      rowsBySql.set(CURATOR_PICKS_SQL, [
        {
          week_starts_on: '2026-11-30',
          title_id: 'a',
          position: 0,
          note: 'Now',
        },
        {
          week_starts_on: '2026-11-23',
          title_id: 'b',
          position: 2,
          note: null,
        },
      ]);
      const curator = await service.getCurator('viewer-1', 'ana', NOW);
      expect(query).toHaveBeenCalledWith(CURATOR_PICKS_SQL, [
        'persona-1',
        '2026-11-30',
        20,
        'viewer-1',
      ]);
      expect(curator.picks).toEqual([
        expect.objectContaining({
          weekStartsOn: '2026-11-30',
          position: 0,
          note: 'Now',
          title: { id: 'a' },
          curator: expect.objectContaining({ id: 'persona-1' }) as unknown,
        }),
        expect.objectContaining({ weekStartsOn: '2026-11-23', position: 2 }),
      ]);
    });

    it('lists published collections naming the persona, by position', async () => {
      expect(CURATOR_COLLECTION_IDS_SQL).toContain(
        `"collection"."status" = 'published'`,
      );
      rowsBySql.set(CURATOR_PERSONA_SQL, [{ ...PERSONA_ROW, kind: 'curator' }]);
      rowsBySql.set(CURATOR_COLLECTION_IDS_SQL, [{ id: 'c2' }, { id: 'c1' }]);
      collectionFind.mockResolvedValue([{ id: 'c1' }, { id: 'c2' }]);
      loadCollectionCards.mockImplementation(
        (_viewerId: string, collections: { id: string }[]) =>
          Promise.resolve(
            collections.map((collection) => ({
              id: collection.id,
              titleCount: 1,
            })),
          ),
      );
      const curator = await service.getCurator('viewer-1', 'ana', NOW);
      expect(curator.collections.map((card) => card.id)).toEqual(['c2', 'c1']);
      expect(loadCollectionCards).toHaveBeenCalledWith(
        'viewer-1',
        expect.any(Array),
      );
    });

    it('leaves out a collection with no film the viewer can see', async () => {
      rowsBySql.set(CURATOR_PERSONA_SQL, [{ ...PERSONA_ROW, kind: 'curator' }]);
      rowsBySql.set(CURATOR_COLLECTION_IDS_SQL, [{ id: 'c1' }, { id: 'c2' }]);
      collectionFind.mockResolvedValue([{ id: 'c1' }, { id: 'c2' }]);
      // `c1` holds only films hidden from this viewer (taken down or hidden
      // by the Cinema block rule), so its per-viewer count is 0.
      loadCollectionCards.mockResolvedValue([
        { id: 'c1', titleCount: 0 },
        { id: 'c2', titleCount: 3 },
      ]);
      const curator = await service.getCurator('viewer-1', 'ana', NOW);
      expect(curator.collections.map((card) => card.id)).toEqual(['c2']);
    });

    it('never sets a city', async () => {
      rowsBySql.set(CURATOR_PERSONA_SQL, [{ ...PERSONA_ROW, kind: 'curator' }]);
      const curator = await service.getCurator('viewer-1', 'ana', NOW);
      expect(curator.persona.city).toBeNull();
    });
  });
});
