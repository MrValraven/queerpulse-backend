import { NotFoundException } from '@nestjs/common';
import type { DataSource } from 'typeorm';
import type { CurrentUserData } from '../auth/decorators/current-user.decorator';
import type { SubprofilePublicReadService } from '../subprofiles/subprofile-public-read.service';
import { titleVisibleThroughBlocksSql } from './cinema-block-sql';
import type { CinemaCardLoader } from './cinema-card-loader.service';
import { FILMMAKER_PERSONA_SQL } from './cinema-people.service';
import { LINKABLE_PERSONA_SQL } from './cinema-persona-checks';
import {
  CinemaPersonaFilmsService,
  PERSONA_CREATOR_CLEAR_SQL,
  PERSONA_FILMS_SQL,
} from './cinema-persona-films.service';
import {
  EMPTY_CINEMA_PERSONA_FILMS,
  type CinemaTitleCard,
} from './cinema-response';
import { visibleCinemaTitleSql } from './cinema-visibility';

const PERSONA_ID = '6f1c8a52-3a52-4d6b-9a39-0d1c5f2f7a10';
const VIEWER_ID = 'viewer-1';
const VIEWER = { userId: VIEWER_ID } as unknown as CurrentUserData;

const PERSONA_ROW = {
  id: PERSONA_ID,
  handle: 'ana-lima',
  display_name: 'Ana Lima',
  kind: 'filmmaker',
  avatar_url: null,
};

describe('CinemaPersonaFilmsService', () => {
  let query: jest.Mock;
  let rowsBySql: Map<string, unknown[]>;
  let resolveReadablePersona: jest.Mock;
  let loadVisibleCardsByIds: jest.Mock;
  let service: CinemaPersonaFilmsService;

  const queriesRun = (): string[] =>
    query.mock.calls.map((call: unknown[]) => call[0] as string);
  const paramsOf = (sql: string): unknown[] | undefined =>
    (
      query.mock.calls.find((call: unknown[]) => call[0] === sql) as
        [string, unknown[]] | undefined
    )?.[1];
  const filmRows = (rows: { title_id: string; roles: string[] }[]): void => {
    rowsBySql.set(PERSONA_FILMS_SQL, rows);
  };
  const cards = (ids: string[]): void => {
    loadVisibleCardsByIds.mockImplementation(() =>
      Promise.resolve(
        new Map(ids.map((id) => [id, { id } as CinemaTitleCard])),
      ),
    );
  };

  beforeEach(() => {
    rowsBySql = new Map<string, unknown[]>([
      [LINKABLE_PERSONA_SQL, [PERSONA_ROW]],
      [PERSONA_CREATOR_CLEAR_SQL, [{ '?column?': 1 }]],
      [PERSONA_FILMS_SQL, []],
      [FILMMAKER_PERSONA_SQL, []],
    ]);
    query = jest.fn((sql: string) => Promise.resolve(rowsBySql.get(sql) ?? []));
    resolveReadablePersona = jest.fn().mockResolvedValue({
      persona: { id: PERSONA_ID },
      isOwner: false,
    });
    loadVisibleCardsByIds = jest.fn().mockResolvedValue(new Map());
    service = new CinemaPersonaFilmsService(
      { query } as unknown as DataSource,
      { loadVisibleCardsByIds } as unknown as CinemaCardLoader,
      { resolveReadablePersona } as unknown as SubprofilePublicReadService,
    );
  });

  it('answers empty for a persona the viewer cannot read and runs no film query', async () => {
    resolveReadablePersona.mockRejectedValue(
      new NotFoundException('Persona not found'),
    );
    await expect(service.listForPersona(VIEWER, PERSONA_ID)).resolves.toEqual({
      films: [],
      filmmakerPagePath: null,
    });
    expect(queriesRun()).toEqual([]);
    expect(queriesRun()).not.toContain(PERSONA_FILMS_SQL);
  });

  it('answers empty for a persona that is not linkable', async () => {
    rowsBySql.set(LINKABLE_PERSONA_SQL, []);
    await expect(service.listForPersona(VIEWER, PERSONA_ID)).resolves.toEqual({
      films: [],
      filmmakerPagePath: null,
    });
    expect(queriesRun()).not.toContain(PERSONA_CREATOR_CLEAR_SQL);
    expect(queriesRun()).not.toContain(PERSONA_FILMS_SQL);
    expect(queriesRun()).not.toContain(FILMMAKER_PERSONA_SQL);
  });

  it('answers empty when the persona creator is blocked', async () => {
    rowsBySql.set(PERSONA_CREATOR_CLEAR_SQL, []);
    filmRows([{ title_id: 't1', roles: ['director'] }]);
    await expect(service.listForPersona(VIEWER, PERSONA_ID)).resolves.toEqual({
      films: [],
      filmmakerPagePath: null,
    });
    expect(paramsOf(PERSONA_CREATOR_CLEAR_SQL)).toEqual([
      PERSONA_ID,
      VIEWER_ID,
    ]);
    expect(queriesRun()).not.toContain(PERSONA_FILMS_SQL);
    expect(queriesRun()).not.toContain(FILMMAKER_PERSONA_SQL);
    expect(loadVisibleCardsByIds).not.toHaveBeenCalled();
  });

  it('returns a fresh empty answer each time so a caller cannot change the shared one', async () => {
    rowsBySql.set(LINKABLE_PERSONA_SQL, []);
    const first = await service.listForPersona(VIEWER, PERSONA_ID);
    first.films.push({} as never);
    const second = await service.listForPersona(VIEWER, PERSONA_ID);
    expect(second.films).toEqual([]);
    expect(EMPTY_CINEMA_PERSONA_FILMS.films).toEqual([]);
  });

  it('lists films in SQL order with roles in vocabulary order and drops ids without a card', async () => {
    filmRows([
      { title_id: 't2', roles: ['writer', 'director'] },
      { title_id: 'gone', roles: ['cast'] },
      { title_id: 't1', roles: ['cast'] },
    ]);
    cards(['t1', 't2']);
    const result = await service.listForPersona(VIEWER, PERSONA_ID);
    expect(result.films.map((entry) => entry.title.id)).toEqual(['t2', 't1']);
    expect(result.films[0]?.roles).toEqual(['director', 'writer']);
    expect(loadVisibleCardsByIds).toHaveBeenCalledWith(VIEWER_ID, [
      't2',
      'gone',
      't1',
    ]);
  });

  it('passes the viewer and the 200 cap to the film query', async () => {
    await service.listForPersona(VIEWER, PERSONA_ID);
    expect(paramsOf(PERSONA_FILMS_SQL)).toEqual([PERSONA_ID, VIEWER_ID, 200]);
  });

  it('links the filmmaker page only when that page would answer', async () => {
    rowsBySql.set(FILMMAKER_PERSONA_SQL, [PERSONA_ROW]);
    const withPage = await service.listForPersona(VIEWER, PERSONA_ID);
    expect(withPage.filmmakerPagePath).toBe('/cinema/filmmakers/ana-lima');
    expect(paramsOf(FILMMAKER_PERSONA_SQL)).toEqual([
      'ana-lima',
      'filmmaker',
      VIEWER_ID,
    ]);

    rowsBySql.set(FILMMAKER_PERSONA_SQL, []);
    const withoutPage = await service.listForPersona(VIEWER, PERSONA_ID);
    expect(withoutPage.filmmakerPagePath).toBeNull();
  });

  it('reads films through the visibility and block rules', () => {
    expect(PERSONA_FILMS_SQL).toContain(visibleCinemaTitleSql('title'));
    expect(PERSONA_FILMS_SQL).toContain(
      titleVisibleThroughBlocksSql('title', '$2'),
    );
    expect(PERSONA_FILMS_SQL.trimEnd().endsWith('LIMIT $3')).toBe(true);
  });

  it('checks the persona creator against blocks with the viewer', () => {
    expect(PERSONA_CREATOR_CLEAR_SQL).toContain('"persona"."id" = $1');
    expect(PERSONA_CREATOR_CLEAR_SQL).toContain('NOT ');
    expect(PERSONA_CREATOR_CLEAR_SQL).toContain('$2');
  });

  it('consults a creator block for a linked persona only, so an unlinked one keeps its films (SEC-133)', () => {
    const linkedOnlyClause = `"cinema_block_creator"."link_visibility" = 'linked'`;
    // The persona gate, the film list and the filmmaker page link all read
    // the linked-only block test: an unlinked persona whose creator is
    // blocked with the viewer keeps its Films section and Cinema link.
    expect(PERSONA_CREATOR_CLEAR_SQL).toContain(linkedOnlyClause);
    expect(PERSONA_FILMS_SQL).toContain(linkedOnlyClause);
    expect(FILMMAKER_PERSONA_SQL).toContain(linkedOnlyClause);
  });

  it('lets a resolver error other than 404 propagate', async () => {
    const databaseFault = new Error('connection lost');
    resolveReadablePersona.mockRejectedValue(databaseFault);
    await expect(service.listForPersona(VIEWER, PERSONA_ID)).rejects.toBe(
      databaseFault,
    );
    expect(queriesRun()).toEqual([]);
  });
});
