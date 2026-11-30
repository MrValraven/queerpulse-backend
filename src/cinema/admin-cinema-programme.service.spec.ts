import type { DataSource } from 'typeorm';
import type { ModAuditService } from '../moderation/mod-audit.service';
import {
  AdminCinemaProgrammeService,
  PROGRAMME_CURATORS_SQL,
  PROGRAMME_VISIBLE_TITLES_SQL,
  PROGRAMME_WEEKS_SQL,
  PROGRAMME_WEEK_LOCK_SQL,
} from './admin-cinema-programme.service';
import { HUB_WEEK_SQL } from './cinema-home.service';
import { LINKABLE_PERSONA_SQL } from './cinema-persona-checks';
import { CinemaProgrammePick } from './entities/cinema-programme-pick.entity';

jest.mock('./cinema-home.service', () => ({
  HUB_WEEK_SQL: 'SELECT hub_week',
}));

// Wednesday 2026-12-02 in Lisbon, so the hub week starts 2026-11-30.
const NOW = new Date('2026-12-02T10:00:00.000Z');
const CURRENT_WEEK = '2026-11-30';
const UPDATED_AT = new Date('2026-11-20T10:00:00.000Z');

function makeTitle(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    slug: `film-${id}`,
    kind: 'short',
    title: `Film ${id}`,
    format: 'narrative',
    status: 'ready',
    coverImageUrl: null,
    durationSeconds: 600,
    publishedAt: UPDATED_AT,
    removedAt: null,
    viewCount: 0,
    updatedAt: UPDATED_AT,
    ...overrides,
  };
}

function makePick(
  weekStartsOn: string,
  titleId: string,
  position: number,
  overrides: Record<string, unknown> = {},
) {
  return {
    id: `pick-${weekStartsOn}-${position}`,
    weekStartsOn,
    titleId,
    position,
    note: null,
    curatorPersonaId: null,
    title: makeTitle(titleId),
    ...overrides,
  };
}

const CURATOR_ROW = {
  id: 'curator-1',
  handle: 'rosa',
  display_name: 'Rosa',
  kind: 'curator',
  avatar_url: null,
};

describe('AdminCinemaProgrammeService', () => {
  let visibleTitleIds: string[];
  let linkablePersonas: Record<string, unknown>;
  let hubWeek: string | null;
  let storedPicks: ReturnType<typeof makePick>[];
  let manager: {
    query: jest.Mock;
    find: jest.Mock;
    delete: jest.Mock;
    insert: jest.Mock;
  };
  let dataSource: {
    manager: unknown;
    query: jest.Mock;
    transaction: jest.Mock;
  };
  let modAudit: { writeAuditLog: jest.Mock };
  let service: AdminCinemaProgrammeService;

  beforeEach(() => {
    visibleTitleIds = ['t1', 't2'];
    linkablePersonas = { 'curator-1': CURATOR_ROW };
    hubWeek = CURRENT_WEEK;
    storedPicks = [];
    manager = {
      query: jest.fn((sql: string, params: unknown[]) => {
        if (sql === PROGRAMME_WEEK_LOCK_SQL) return Promise.resolve([]);
        if (sql === PROGRAMME_VISIBLE_TITLES_SQL) {
          const asked = params[0] as string[];
          return Promise.resolve(
            asked
              .filter((titleId) => visibleTitleIds.includes(titleId))
              .map((titleId) => ({ id: titleId })),
          );
        }
        if (sql === LINKABLE_PERSONA_SQL) {
          const row = linkablePersonas[params[0] as string];
          return Promise.resolve(row ? [row] : []);
        }
        if (sql === PROGRAMME_CURATORS_SQL) {
          return Promise.resolve([CURATOR_ROW]);
        }
        if (sql === HUB_WEEK_SQL) return Promise.resolve([{ week: hubWeek }]);
        return Promise.resolve([]);
      }),
      find: jest.fn(() => Promise.resolve(storedPicks)),
      delete: jest.fn().mockResolvedValue({ affected: 2, raw: [] }),
      insert: jest.fn().mockResolvedValue(undefined),
    };
    dataSource = {
      manager,
      query: jest.fn().mockResolvedValue([]),
      transaction: jest.fn((work: (entityManager: unknown) => unknown) =>
        work(manager),
      ),
    };
    modAudit = { writeAuditLog: jest.fn().mockResolvedValue('audit-1') };
    service = new AdminCinemaProgrammeService(
      dataSource as unknown as DataSource,
      modAudit as unknown as ModAuditService,
    );
  });

  function insertedPicks(): Record<string, unknown>[] {
    const [firstInsertCall] = manager.insert.mock.calls as unknown[][];
    return firstInsertCall![1] as Record<string, unknown>[];
  }

  describe('saveWeek', () => {
    it('answers 422 cinema_programme_week_not_monday for a Tuesday', async () => {
      await expect(
        service.saveWeek('staff-1', '2026-12-01', {
          picks: [{ titleId: 't1' }],
        }),
      ).rejects.toMatchObject({
        response: {
          code: 'cinema_programme_week_not_monday',
          statusCode: 422,
        },
      });
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    it('answers 400 for a malformed date', async () => {
      await expect(
        service.saveWeek('staff-1', '30-11-2026', {
          picks: [{ titleId: 't1' }],
        }),
      ).rejects.toMatchObject({
        status: 400,
        response: {
          message: 'weekStartsOn must be a date written YYYY-MM-DD',
        },
      });
      await expect(
        service.saveWeek('staff-1', '2026-02-30', {
          picks: [{ titleId: 't1' }],
        }),
      ).rejects.toMatchObject({ status: 400 });
    });

    it('answers 400 when a film is picked twice in one week', async () => {
      await expect(
        service.saveWeek('staff-1', CURRENT_WEEK, {
          picks: [{ titleId: 't1' }, { titleId: 't1' }],
        }),
      ).rejects.toMatchObject({ status: 400 });
    });

    it('answers 422 cinema_programme_title_not_visible for a draft pick and writes nothing', async () => {
      await expect(
        service.saveWeek('staff-1', CURRENT_WEEK, {
          picks: [{ titleId: 't1' }, { titleId: 'draft-title' }],
        }),
      ).rejects.toMatchObject({
        response: {
          code: 'cinema_programme_title_not_visible',
          statusCode: 422,
        },
      });
      expect(manager.delete).not.toHaveBeenCalled();
      expect(manager.insert).not.toHaveBeenCalled();
      expect(modAudit.writeAuditLog).not.toHaveBeenCalled();
    });

    it('stores index 0 as the cover and replaces the week', async () => {
      storedPicks = [
        makePick(CURRENT_WEEK, 't2', 0, { note: 'Opening night' }),
        makePick(CURRENT_WEEK, 't1', 1),
      ];
      const week = await service.saveWeek(
        'staff-1',
        CURRENT_WEEK,
        {
          picks: [{ titleId: 't2', note: 'Opening night' }, { titleId: 't1' }],
        },
        NOW,
      );
      expect(manager.delete).toHaveBeenCalledWith(CinemaProgrammePick, {
        weekStartsOn: CURRENT_WEEK,
      });
      expect(manager.delete.mock.invocationCallOrder[0]!).toBeLessThan(
        manager.insert.mock.invocationCallOrder[0]!,
      );
      expect(insertedPicks()).toEqual([
        expect.objectContaining({
          weekStartsOn: CURRENT_WEEK,
          titleId: 't2',
          position: 0,
          note: 'Opening night',
          createdById: 'staff-1',
        }),
        expect.objectContaining({
          titleId: 't1',
          position: 1,
          note: null,
          curatorPersonaId: null,
        }),
      ]);
      expect(week.weekStartsOn).toBe(CURRENT_WEEK);
      expect(week.isCurrent).toBe(true);
      expect(week.picks.map((pick) => pick.title.id)).toEqual(['t2', 't1']);
    });

    it('takes the week lock before it checks anything', async () => {
      await service.saveWeek(
        'staff-1',
        CURRENT_WEEK,
        { picks: [{ titleId: 't1' }] },
        NOW,
      );
      expect(manager.query.mock.calls[0]).toEqual([
        PROGRAMME_WEEK_LOCK_SQL,
        [`cinema_programme_week:${CURRENT_WEEK}`],
      ]);
    });

    it('audits the save in the same transaction with the date and pick count', async () => {
      await service.saveWeek(
        'staff-1',
        CURRENT_WEEK,
        { picks: [{ titleId: 't1' }, { titleId: 't2' }] },
        NOW,
      );
      expect(modAudit.writeAuditLog).toHaveBeenCalledWith(
        null,
        'staff-1',
        'cinema_programme_week_saved',
        undefined,
        `${CURRENT_WEEK}: picks=2`,
        undefined,
        manager,
        null,
      );
    });

    it('links a pick curator only when the persona is a listenable curator', async () => {
      storedPicks = [
        makePick(CURRENT_WEEK, 't1', 0, { curatorPersonaId: 'curator-1' }),
      ];
      const week = await service.saveWeek(
        'staff-1',
        CURRENT_WEEK,
        { picks: [{ titleId: 't1', curatorPersonaId: 'curator-1' }] },
        NOW,
      );
      expect(insertedPicks()[0]).toMatchObject({
        curatorPersonaId: 'curator-1',
      });
      expect(week.picks[0]!.curator).toMatchObject({
        id: 'curator-1',
        name: 'Rosa',
      });

      await expect(
        service.saveWeek('staff-1', CURRENT_WEEK, {
          picks: [{ titleId: 't1', curatorPersonaId: 'gone' }],
        }),
      ).rejects.toMatchObject({
        response: { code: 'cinema_persona_not_linkable', statusCode: 422 },
      });

      linkablePersonas['filmmaker-1'] = {
        ...CURATOR_ROW,
        id: 'filmmaker-1',
        kind: 'filmmaker',
      };
      await expect(
        service.saveWeek('staff-1', CURRENT_WEEK, {
          picks: [{ titleId: 't1', curatorPersonaId: 'filmmaker-1' }],
        }),
      ).rejects.toMatchObject({
        response: { code: 'cinema_curator_persona_kind', statusCode: 422 },
      });
    });
  });

  describe('listWeeks', () => {
    it('lists future weeks plus 12 past ones, newest first, and flags the hub week', async () => {
      dataSource.query.mockResolvedValueOnce([
        { week: '2026-12-07' },
        { week: CURRENT_WEEK },
        { week: '2026-11-23' },
      ]);
      storedPicks = [
        makePick('2026-12-07', 't1', 0),
        makePick(CURRENT_WEEK, 't2', 0),
        makePick(CURRENT_WEEK, 't1', 1),
        makePick('2026-11-23', 't1', 0),
      ];
      const weeks = await service.listWeeks(undefined, NOW);
      expect(dataSource.query).toHaveBeenCalledWith(PROGRAMME_WEEKS_SQL, [
        CURRENT_WEEK,
        12,
      ]);
      expect(weeks.map((week) => week.weekStartsOn)).toEqual([
        '2026-12-07',
        CURRENT_WEEK,
        '2026-11-23',
      ]);
      expect(weeks.map((week) => week.isCurrent)).toEqual([false, true, false]);
      expect(weeks[1]!.picks.map((pick) => pick.position)).toEqual([0, 1]);
      expect(manager.query).toHaveBeenCalledWith(HUB_WEEK_SQL, [CURRENT_WEEK]);
    });

    it('measures the 12 past weeks from the Monday of `before`', async () => {
      await service.listWeeks('2026-09-17', NOW);
      expect(dataSource.query).toHaveBeenCalledWith(PROGRAMME_WEEKS_SQL, [
        '2026-09-14',
        12,
      ]);
    });

    it('answers an empty list without further reads when no week holds picks', async () => {
      await expect(service.listWeeks(undefined, NOW)).resolves.toEqual([]);
      expect(manager.find).not.toHaveBeenCalled();
    });

    it('keeps a pick of a taken down film in the admin read', async () => {
      dataSource.query.mockResolvedValueOnce([{ week: CURRENT_WEEK }]);
      storedPicks = [
        makePick(CURRENT_WEEK, 't1', 0, {
          title: makeTitle('t1', { removedAt: UPDATED_AT }),
        }),
      ];
      const weeks = await service.listWeeks(undefined, NOW);
      expect(weeks[0]!.picks[0]).toMatchObject({
        position: 0,
        title: { id: 't1', removedAt: UPDATED_AT.toISOString() },
      });
    });

    it('flags no week as current while the hub has no visible pick', async () => {
      hubWeek = null;
      dataSource.query.mockResolvedValueOnce([{ week: CURRENT_WEEK }]);
      storedPicks = [makePick(CURRENT_WEEK, 't1', 0)];
      const weeks = await service.listWeeks(undefined, NOW);
      expect(weeks[0]!.isCurrent).toBe(false);
    });
  });

  describe('deleteWeek', () => {
    it('answers 404 cinema_programme_week_not_found for an empty week', async () => {
      manager.delete.mockResolvedValueOnce({ affected: 0, raw: [] });
      await expect(
        service.deleteWeek('staff-1', '2026-06-01'),
      ).rejects.toMatchObject({
        response: {
          code: 'cinema_programme_week_not_found',
          statusCode: 404,
        },
      });
      expect(modAudit.writeAuditLog).not.toHaveBeenCalled();
    });

    it('removes the picks and audits the delete', async () => {
      await service.deleteWeek('staff-1', CURRENT_WEEK);
      expect(manager.delete).toHaveBeenCalledWith(CinemaProgrammePick, {
        weekStartsOn: CURRENT_WEEK,
      });
      expect(modAudit.writeAuditLog).toHaveBeenCalledWith(
        null,
        'staff-1',
        'cinema_programme_week_deleted',
        undefined,
        `${CURRENT_WEEK}: picks=2`,
        undefined,
        manager,
        null,
      );
    });

    it('answers 400 for a malformed date', async () => {
      await expect(
        service.deleteWeek('staff-1', 'next-week'),
      ).rejects.toMatchObject({ status: 400 });
    });
  });
});
