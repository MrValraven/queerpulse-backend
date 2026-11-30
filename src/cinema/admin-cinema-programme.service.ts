import { BadRequestException, Injectable } from '@nestjs/common';
import { DataSource, EntityManager, In } from 'typeorm';
import { ModAuditService } from '../moderation/mod-audit.service';
import {
  type AdminCinemaTitleRow,
  toAdminCinemaTitleRow,
} from './admin-cinema-title-reader.service';
import { writeCinemaAudit } from './cinema-audit';
import { HUB_WEEK_SQL } from './cinema-home.service';
import { assertLinkablePersona } from './cinema-persona-checks';
import {
  cinemaHubToday,
  currentProgrammeWeekStart,
  isIsoDate,
  isMonday,
  mondayOf,
} from './cinema-programme-week';
import {
  CINEMA_PERSONA_COLUMNS_SQL,
  toCinemaPersonaRef,
  type CinemaPersonaRef,
  type CinemaPersonaRow,
} from './cinema-response';
import { visibleCinemaTitleSql } from './cinema-visibility';
import {
  CINEMA_AUDIT_ACTIONS,
  CINEMA_LIMITS,
  cinemaError,
} from './cinema.constants';
import {
  type SaveCinemaProgrammeWeekDto,
  type CinemaProgrammePickDto,
} from './dto/admin-cinema-programme.dto';
import { CinemaProgrammePick } from './entities/cinema-programme-pick.entity';

export interface AdminCinemaProgrammeWeek {
  weekStartsOn: string;
  picks: {
    title: AdminCinemaTitleRow;
    position: number;
    note: string | null;
    curator: CinemaPersonaRef | null;
  }[];
  /** The week the hub shows today. */
  isCurrent: boolean;
}

/** `$1` is the Monday of `before`, `$2` the number of past weeks. Every week
 *  that holds picks after `$1`, plus the `$2` most recent weeks on or before
 *  it, newest first (plan D16). */
export const PROGRAMME_WEEKS_SQL = `(SELECT DISTINCT "pick"."week_starts_on"::text AS "week"
   FROM "cinema_programme_picks" "pick"
  WHERE "pick"."week_starts_on" > $1::date)
UNION ALL
(SELECT DISTINCT "pick"."week_starts_on"::text AS "week"
   FROM "cinema_programme_picks" "pick"
  WHERE "pick"."week_starts_on" <= $1::date
  ORDER BY "week" DESC
  LIMIT $2)
ORDER BY "week" DESC`;

/** `$1` is a list of title ids. The ids that pass the visibility rule today. */
export const PROGRAMME_VISIBLE_TITLES_SQL = `SELECT "title"."id"
  FROM "cinema_titles" "title"
 WHERE "title"."id" = ANY($1::uuid[]) AND ${visibleCinemaTitleSql('title')}`;

/** `$1` is a list of persona ids. The persona rows as stored, so staff still
 *  see a curator who has stopped being listenable since the save. */
export const PROGRAMME_CURATORS_SQL = `SELECT ${CINEMA_PERSONA_COLUMNS_SQL}
  FROM "subprofiles" "persona"
 WHERE "persona"."id" = ANY($1::uuid[])`;

/** Serialises writes to one programme week. `$1` is the week's Monday. */
export const PROGRAMME_WEEK_LOCK_SQL =
  'SELECT pg_advisory_xact_lock(hashtext($1))';

const WEEK_FORMAT_MESSAGE = 'weekStartsOn must be a date written YYYY-MM-DD';

function weekLockKey(weekStartsOn: string): string {
  return `cinema_programme_week:${weekStartsOn}`;
}

function assertIsoDateParam(weekStartsOn: string): void {
  if (!isIsoDate(weekStartsOn)) {
    throw new BadRequestException(WEEK_FORMAT_MESSAGE);
  }
}

/**
 * Staff programming of the Cinema hub: one row set per Monday (Europe/Lisbon),
 * saved whole as 1 to 8 picks where index 0 is the cover. A week has no
 * publish state; the hub shows it once it starts. Every write takes the
 * week's advisory lock and records its audit row in the same transaction.
 * Picks of films taken down after the save stay stored and show here; member
 * reads drop them.
 */
@Injectable()
export class AdminCinemaProgrammeService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly modAudit: ModAuditService,
  ) {}

  async listWeeks(
    before: string | undefined,
    now: Date = new Date(),
  ): Promise<AdminCinemaProgrammeWeek[]> {
    const boundaryMonday = mondayOf(before ?? cinemaHubToday(now));
    const weekRows = await this.dataSource.query<{ week: string }[]>(
      PROGRAMME_WEEKS_SQL,
      [boundaryMonday, CINEMA_LIMITS.programmePastWeeks],
    );
    return this.readWeeks(
      this.dataSource.manager,
      weekRows.map((row) => row.week),
      now,
    );
  }

  async saveWeek(
    actorId: string,
    weekStartsOn: string,
    dto: SaveCinemaProgrammeWeekDto,
    now: Date = new Date(),
  ): Promise<AdminCinemaProgrammeWeek> {
    assertIsoDateParam(weekStartsOn);
    if (!isMonday(weekStartsOn)) {
      throw cinemaError('cinema_programme_week_not_monday');
    }
    const titleIds = dto.picks.map((pick) => pick.titleId);
    if (new Set(titleIds).size !== titleIds.length) {
      throw new BadRequestException('picks must name each film once per week');
    }
    await this.dataSource.transaction(async (manager) => {
      await manager.query(PROGRAMME_WEEK_LOCK_SQL, [weekLockKey(weekStartsOn)]);
      await this.assertTitlesVisible(manager, titleIds);
      await this.assertCuratorsLinkable(manager, dto.picks);
      await manager.delete(CinemaProgrammePick, { weekStartsOn });
      await manager.insert(
        CinemaProgrammePick,
        dto.picks.map((pick, position) => ({
          weekStartsOn,
          titleId: pick.titleId,
          position,
          note: pick.note?.trim() ? pick.note.trim() : null,
          curatorPersonaId: pick.curatorPersonaId ?? null,
          createdById: actorId,
        })),
      );
      await writeCinemaAudit(this.modAudit, manager, {
        actorId,
        action: CINEMA_AUDIT_ACTIONS.programmeWeekSaved,
        subjectId: weekStartsOn,
        detail: `picks=${dto.picks.length}`,
      });
    });
    const savedWeeks = await this.readWeeks(
      this.dataSource.manager,
      [weekStartsOn],
      now,
    );
    const savedWeek = savedWeeks[0];
    if (!savedWeek) {
      throw cinemaError('cinema_programme_week_not_found');
    }
    return savedWeek;
  }

  async deleteWeek(actorId: string, weekStartsOn: string): Promise<void> {
    assertIsoDateParam(weekStartsOn);
    await this.dataSource.transaction(async (manager) => {
      await manager.query(PROGRAMME_WEEK_LOCK_SQL, [weekLockKey(weekStartsOn)]);
      const result = await manager.delete(CinemaProgrammePick, {
        weekStartsOn,
      });
      const deletedCount = result.affected ?? 0;
      if (deletedCount === 0) {
        throw cinemaError('cinema_programme_week_not_found');
      }
      await writeCinemaAudit(this.modAudit, manager, {
        actorId,
        action: CINEMA_AUDIT_ACTIONS.programmeWeekDeleted,
        subjectId: weekStartsOn,
        detail: `picks=${deletedCount}`,
      });
    });
  }

  /** A pick of a draft, unpublished, taken down or unknown film answers
   *  `cinema_programme_title_not_visible`. */
  private async assertTitlesVisible(
    manager: EntityManager,
    titleIds: string[],
  ): Promise<void> {
    const visibleRows = await manager.query<{ id: string }[]>(
      PROGRAMME_VISIBLE_TITLES_SQL,
      [titleIds],
    );
    const visibleIds = new Set(visibleRows.map((row) => row.id));
    if (titleIds.some((titleId) => !visibleIds.has(titleId))) {
      throw cinemaError('cinema_programme_title_not_visible');
    }
  }

  private async assertCuratorsLinkable(
    manager: EntityManager,
    picks: CinemaProgrammePickDto[],
  ): Promise<void> {
    const curatorIds = new Set<string>();
    for (const pick of picks) {
      if (pick.curatorPersonaId) {
        curatorIds.add(pick.curatorPersonaId);
      }
    }
    for (const curatorId of curatorIds) {
      await assertLinkablePersona(manager, curatorId, {
        requiredKind: 'curator',
      });
    }
  }

  /** The weeks in the order given, each with its picks by position. */
  private async readWeeks(
    runner: EntityManager,
    weekStartsOnList: string[],
    now: Date,
  ): Promise<AdminCinemaProgrammeWeek[]> {
    if (weekStartsOnList.length === 0) {
      return [];
    }
    const picks = await runner.find(CinemaProgrammePick, {
      where: { weekStartsOn: In(weekStartsOnList) },
      relations: { title: true },
      order: { weekStartsOn: 'DESC', position: 'ASC' },
    });
    const curatorsById = await this.loadCurators(runner, picks);
    const currentWeek = await this.readCurrentHubWeek(runner, now);
    return weekStartsOnList.map((weekStartsOn) => ({
      weekStartsOn,
      picks: picks
        .filter((pick) => pick.weekStartsOn === weekStartsOn)
        .flatMap((pick) =>
          pick.title
            ? [
                {
                  title: toAdminCinemaTitleRow(pick.title),
                  position: pick.position,
                  note: pick.note,
                  curator: pick.curatorPersonaId
                    ? (curatorsById.get(pick.curatorPersonaId) ?? null)
                    : null,
                },
              ]
            : [],
        ),
      isCurrent: currentWeek === weekStartsOn,
    }));
  }

  private async loadCurators(
    runner: EntityManager,
    picks: CinemaProgrammePick[],
  ): Promise<Map<string, CinemaPersonaRef>> {
    const curatorIds = [
      ...new Set(
        picks
          .map((pick) => pick.curatorPersonaId)
          .filter((curatorId): curatorId is string => curatorId !== null),
      ),
    ];
    if (curatorIds.length === 0) {
      return new Map();
    }
    const rows = await runner.query<CinemaPersonaRow[]>(
      PROGRAMME_CURATORS_SQL,
      [curatorIds],
    );
    return new Map(rows.map((row) => [row.id, toCinemaPersonaRef(row)]));
  }

  /** The Monday of the week the hub shows today, or null with no visible pick. */
  private async readCurrentHubWeek(
    runner: EntityManager,
    now: Date,
  ): Promise<string | null> {
    const rows = await runner.query<{ week: string | null }[]>(HUB_WEEK_SQL, [
      currentProgrammeWeekStart(now),
    ]);
    return rows[0]?.week ?? null;
  }
}
