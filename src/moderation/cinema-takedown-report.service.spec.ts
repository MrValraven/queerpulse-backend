import { EntityManager } from 'typeorm';
import type { CinemaTakedownReason } from '../cinema/cinema.constants';
import { NotificationType } from '../notifications/entities/notification.entity';
import { NotificationsService } from '../notifications/notifications.service';
import {
  Report,
  ReportStatus,
  ReportSubjectType,
} from '../reports/entities/report.entity';
import {
  CINEMA_TITLE_REPORTS_PREDICATE,
  CinemaTakedownReportService,
} from './cinema-takedown-report.service';

const NAMED_REPORT_ID = 'f1000000-0000-4000-8000-0000000000aa';
const SECOND_REPORT_ID = 'f1100000-0000-4000-8000-0000000000bb';
const THIRD_REPORT_ID = 'f1200000-0000-4000-8000-0000000000cc';
const TITLE_ID = 'f2000000-0000-4000-8000-000000000001';
const OTHER_TITLE_ID = 'f2000000-0000-4000-8000-000000000002';
const STAFF_ID = 'f3000000-0000-4000-8000-000000000001';
const REPORTER_ID = 'f3000000-0000-4000-8000-000000000002';
const OTHER_REPORTER_ID = 'f3000000-0000-4000-8000-000000000003';

const reportRow = (overrides: Partial<Report> = {}): Report =>
  ({
    id: NAMED_REPORT_ID,
    subjectType: ReportSubjectType.CinemaTitle,
    subjectId: TITLE_ID,
    status: ReportStatus.Open,
    reporterId: REPORTER_ID,
    createdAt: new Date('2026-11-20T09:00:00.000Z'),
    resolvedAt: null,
    resolutionActorId: null,
    resolutionAction: null,
    resolutionDuration: null,
    resolutionNote: null,
    resolutionNotified: null,
    ...overrides,
  }) as Report;

type WhereMock = jest.Mock<
  OpenReportsQueryMock,
  [predicate: string, parameters?: Record<string, unknown>]
>;

interface OpenReportsQueryMock {
  setLock: jest.Mock;
  where: WhereMock;
  andWhere: WhereMock;
  orderBy: jest.Mock;
  addOrderBy: jest.Mock;
  getMany: jest.Mock;
}

function openReportsQueryMock(rows: Report[]): OpenReportsQueryMock {
  const queryBuilder = {} as OpenReportsQueryMock;
  for (const method of [
    'setLock',
    'where',
    'andWhere',
    'orderBy',
    'addOrderBy',
  ] as const) {
    queryBuilder[method] = jest.fn().mockReturnValue(queryBuilder);
  }
  queryBuilder.getMany = jest.fn().mockResolvedValue(rows);
  return queryBuilder;
}

describe('CinemaTakedownReportService', () => {
  let namedReport: Report | null;
  let openReports: Report[];
  let openReportsQuery: OpenReportsQueryMock;
  let manager: {
    findOne: jest.Mock;
    createQueryBuilder: jest.Mock;
    save: jest.Mock;
  };
  let notifications: { create: jest.Mock };
  let service: CinemaTakedownReportService;

  beforeEach(() => {
    namedReport = reportRow();
    openReports = [
      reportRow(),
      reportRow({
        id: SECOND_REPORT_ID,
        subjectId: TITLE_ID.toUpperCase(),
        reporterId: OTHER_REPORTER_ID,
      }),
    ];
    manager = {
      findOne: jest.fn(() => Promise.resolve(namedReport)),
      createQueryBuilder: jest.fn(() => {
        openReportsQuery = openReportsQueryMock(openReports);
        return openReportsQuery;
      }),
      save: jest.fn((rows: Report[]) => Promise.resolve(rows)),
    };
    notifications = { create: jest.fn().mockResolvedValue(null) };
    service = new CinemaTakedownReportService(
      notifications as unknown as NotificationsService,
    );
  });

  const resolve = (
    options: {
      reportId?: string | null;
      reasonCode?: CinemaTakedownReason;
      note?: string | null;
    } = {},
  ) =>
    service.resolveWithin(manager as unknown as EntityManager, {
      titleId: TITLE_ID,
      actorId: STAFF_ID,
      reasonCode: options.reasonCode ?? 'report_upheld',
      note: options.note === undefined ? 'Outing in the credits' : options.note,
      reportId: options.reportId === undefined ? null : options.reportId,
    });

  const resolved = (): Report[] => manager.save.mock.calls[0]![0] as Report[];

  it('resolves every open and escalated cinema_title report on the title, case-blind', async () => {
    const outcome = await resolve();

    expect(manager.createQueryBuilder).toHaveBeenCalledWith(Report, 'report');
    expect(openReportsQuery.setLock).toHaveBeenCalledWith('pessimistic_write');
    expect(openReportsQuery.where).toHaveBeenCalledWith(
      expect.stringContaining(
        `"report"."subject_type" = :cinemaTitleSubjectType AND lower("report"."subject_id") = :cinemaReportTitleId`,
      ),
      expect.anything(),
    );
    expect(openReportsQuery.where).toHaveBeenCalledWith(
      CINEMA_TITLE_REPORTS_PREDICATE,
      {
        cinemaTitleSubjectType: 'cinema_title',
        cinemaReportTitleId: TITLE_ID,
      },
    );
    expect(openReportsQuery.andWhere).toHaveBeenCalledWith(
      '"report"."status" IN (:...cinemaReportActionableStatuses)',
      { cinemaReportActionableStatuses: ['open', 'escalated'] },
    );
    expect(outcome.kind).toBe('resolved');
    expect(resolved().map((report) => report.id)).toEqual([
      NAMED_REPORT_ID,
      SECOND_REPORT_ID,
    ]);
    expect(resolved()).toEqual([
      expect.objectContaining({
        status: 'resolved',
        resolutionActorId: STAFF_ID,
        resolutionAction: 'cinema_title_taken_down',
        resolutionDuration: null,
        resolutionNote: 'report_upheld: Outing in the credits',
        resolutionNotified: ['reporter'],
      }),
      expect.objectContaining({ resolutionNotified: ['reporter'] }),
    ]);
  });

  it('records only the reason code when the takedown has no note', async () => {
    await resolve({ note: null, reasonCode: 'rights_claim' });
    for (const report of resolved()) {
      expect(report.resolutionNote).toBe('rights_claim');
    }
  });

  it('resolves the actionable reports when the takedown names none and skips the named lookup', async () => {
    const outcome = await resolve({ reasonCode: 'staff_decision' });
    expect(manager.findOne).not.toHaveBeenCalled();
    expect(outcome.kind).toBe('resolved');
  });

  it('resolves nothing and saves nothing when no report about the title is open', async () => {
    openReports = [];
    expect(await resolve()).toEqual({ kind: 'resolved', reports: [] });
    expect(manager.save).not.toHaveBeenCalled();
  });

  it('locks the named report and matches it to the title in any letter case', async () => {
    namedReport = reportRow({ subjectId: TITLE_ID.toUpperCase() });
    const outcome = await resolve({ reportId: NAMED_REPORT_ID });
    expect(manager.findOne).toHaveBeenCalledWith(Report, {
      where: { id: NAMED_REPORT_ID },
      lock: { mode: 'pessimistic_write' },
    });
    expect(outcome.kind).toBe('resolved');
  });

  it('lists no reporter when the reporter is the acting staff member or anonymous', async () => {
    openReports = [
      reportRow({ reporterId: STAFF_ID }),
      reportRow({ id: SECOND_REPORT_ID, reporterId: null }),
    ];
    await resolve();
    expect(resolved().map((report) => report.resolutionNotified)).toEqual([
      [],
      [],
    ]);
  });

  it.each([
    ['a report that does not exist', null],
    [
      'a report about another subject type',
      reportRow({ subjectType: ReportSubjectType.Subprofile }),
    ],
    ['a report about another title', reportRow({ subjectId: OTHER_TITLE_ID })],
  ])('refuses %s as mismatch and writes nothing', async (_label, row) => {
    namedReport = row;
    expect(await resolve({ reportId: NAMED_REPORT_ID })).toEqual({
      kind: 'mismatch',
    });
    expect(manager.createQueryBuilder).not.toHaveBeenCalled();
    expect(manager.save).not.toHaveBeenCalled();
  });

  it.each(['rights_claim', 'filmmaker_withdrawn', 'staff_decision'] as const)(
    'refuses a named report with the reason %s as mismatch',
    async (reasonCode) => {
      expect(await resolve({ reportId: NAMED_REPORT_ID, reasonCode })).toEqual({
        kind: 'mismatch',
      });
      expect(manager.createQueryBuilder).not.toHaveBeenCalled();
      expect(manager.save).not.toHaveBeenCalled();
    },
  );

  it('refuses a resolved named report as not_open and writes nothing', async () => {
    namedReport = reportRow({
      status: ReportStatus.Resolved,
      resolutionAction: 'cinema_title_taken_down',
    });
    expect(await resolve({ reportId: NAMED_REPORT_ID })).toEqual({
      kind: 'not_open',
    });
    expect(manager.createQueryBuilder).not.toHaveBeenCalled();
    expect(manager.save).not.toHaveBeenCalled();
  });

  it('resolves an escalated named report together with an escalated sibling', async () => {
    namedReport = reportRow({ status: ReportStatus.Escalated });
    openReports = [
      reportRow({ status: ReportStatus.Escalated }),
      reportRow({
        id: SECOND_REPORT_ID,
        status: ReportStatus.Escalated,
        reporterId: OTHER_REPORTER_ID,
      }),
    ];
    expect((await resolve({ reportId: NAMED_REPORT_ID })).kind).toBe(
      'resolved',
    );
    expect(resolved().map((report) => report.status)).toEqual([
      'resolved',
      'resolved',
    ]);
  });

  it('sends one receipt per reporter after commit', async () => {
    await service.notifyReportersBestEffort(
      [
        reportRow({ status: ReportStatus.Resolved }),
        reportRow({
          id: SECOND_REPORT_ID,
          status: ReportStatus.Resolved,
          reporterId: OTHER_REPORTER_ID,
        }),
        // The first reporter's second report about the same film.
        reportRow({ id: THIRD_REPORT_ID, status: ReportStatus.Resolved }),
      ],
      STAFF_ID,
    );

    expect(notifications.create).toHaveBeenCalledTimes(2);
    expect(notifications.create).toHaveBeenCalledWith(
      REPORTER_ID,
      NotificationType.ReportResolved,
      {
        source: 'report',
        reportId: NAMED_REPORT_ID,
        reference: 'QPR-2026-F100',
        subjectType: 'cinema_title',
        outcome: 'resolved',
      },
    );
    expect(notifications.create).toHaveBeenCalledWith(
      OTHER_REPORTER_ID,
      NotificationType.ReportResolved,
      expect.objectContaining({ reportId: SECOND_REPORT_ID }),
    );
  });

  it('sends nothing for an anonymous report or to the acting staff member', async () => {
    await service.notifyReportersBestEffort(
      [reportRow({ reporterId: null }), reportRow({ reporterId: STAFF_ID })],
      STAFF_ID,
    );
    expect(notifications.create).not.toHaveBeenCalled();
  });

  it('keeps telling the other reporters when one receipt fails', async () => {
    notifications.create
      .mockRejectedValueOnce(new Error('pool exhausted'))
      .mockResolvedValueOnce(null);
    await expect(
      service.notifyReportersBestEffort(
        [
          reportRow(),
          reportRow({ id: SECOND_REPORT_ID, reporterId: OTHER_REPORTER_ID }),
        ],
        STAFF_ID,
      ),
    ).resolves.toBeUndefined();
    expect(notifications.create).toHaveBeenCalledTimes(2);
  });
});
