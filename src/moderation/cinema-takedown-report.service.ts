import { Injectable } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import {
  CINEMA_AUDIT_ACTIONS,
  type CinemaTakedownReason,
} from '../cinema/cinema.constants';
import { NotificationType } from '../notifications/entities/notification.entity';
import { NotificationsService } from '../notifications/notifications.service';
import {
  Report,
  ReportStatus,
  ReportSubjectType,
} from '../reports/entities/report.entity';
import { formatReportReference } from '../reports/report-reference';
import { ResolutionNotifiedParty } from './moderation-response';

export interface CinemaTakedownReportsInput {
  titleId: string;
  actorId: string;
  /** The takedown reason code. A named report needs `report_upheld`. */
  reasonCode: CinemaTakedownReason;
  /** The staff note, recorded after the reason code in each resolution note. */
  note: string | null;
  /** The report the takedown was started from, when there is one. */
  reportId?: string | null;
}

export type CinemaTakedownReportsOutcome =
  | { kind: 'resolved'; reports: Report[] }
  | { kind: 'mismatch' }
  | { kind: 'not_open' };

/** The reports a film takedown resolves: every `cinema_title` report about the
 *  film, case-blind on the stored subject id. */
export const CINEMA_TITLE_REPORTS_PREDICATE = `("report"."subject_type" = :cinemaTitleSubjectType AND lower("report"."subject_id") = :cinemaReportTitleId)`;

/**
 * Cinema v1: a Cinema takedown resolves every open or escalated
 * `cinema_title` report about the film, inside the takedown's own transaction
 * (`AdminCinemaTitleService.takeDown`). A takedown started from one report
 * (`reportId`) first checks that report: it must be a `cinema_title` report
 * about this film, and the takedown's reason must be `report_upheld`, or the
 * whole takedown fails as a `mismatch`. A named report that is already
 * resolved is `not_open`.
 *
 * The resolved report carries the fields `ModerationService.actOnReport`
 * writes when `PATCH /mod/reports/:id` resolves a report, and each reporter's
 * receipt is the same `ReportResolved` row with the same payload.
 * `resolutionAction` reads `cinema_title_taken_down` and `resolutionNote`
 * holds the reason code, followed by the staff note when there is one.
 * `resolutionNotified` lists `reporter` when a reachable reporter other than
 * the acting staff member filed the report. Films are staff-owned, so no
 * member is listed and no report audit row names a target member.
 */
@Injectable()
export class CinemaTakedownReportService {
  constructor(private readonly notifications: NotificationsService) {}

  /**
   * Checks the named report (when there is one), then locks and resolves
   * every actionable `cinema_title` report about the film. Actionable means
   * open or escalated, the same set the moderation console still acts on. A
   * named report that is missing, about another subject or another film, or
   * paired with a reason other than `report_upheld`, is a `mismatch`; one
   * already resolved is `not_open`; either writes nothing. The film id
   * compares case-blind, since a report can hold the uuid in any letter case.
   */
  async resolveWithin(
    manager: EntityManager,
    input: CinemaTakedownReportsInput,
  ): Promise<CinemaTakedownReportsOutcome> {
    const titleId = input.titleId.toLowerCase();
    if (input.reportId) {
      const namedReport = await manager.findOne(Report, {
        where: { id: input.reportId },
        lock: { mode: 'pessimistic_write' },
      });
      if (
        !namedReport ||
        namedReport.subjectType !== ReportSubjectType.CinemaTitle ||
        namedReport.subjectId.toLowerCase() !== titleId ||
        input.reasonCode !== 'report_upheld'
      ) {
        return { kind: 'mismatch' };
      }
      if (namedReport.status === ReportStatus.Resolved) {
        return { kind: 'not_open' };
      }
    }
    const openReports = await manager
      .createQueryBuilder(Report, 'report')
      .setLock('pessimistic_write')
      .where(CINEMA_TITLE_REPORTS_PREDICATE, {
        cinemaTitleSubjectType: ReportSubjectType.CinemaTitle,
        cinemaReportTitleId: titleId,
      })
      .andWhere('"report"."status" IN (:...cinemaReportActionableStatuses)', {
        cinemaReportActionableStatuses: [
          ReportStatus.Open,
          ReportStatus.Escalated,
        ],
      })
      .orderBy('report.createdAt', 'ASC')
      .addOrderBy('report.id', 'ASC')
      .getMany();
    if (!openReports.length) {
      return { kind: 'resolved', reports: [] };
    }
    const resolvedAt = new Date();
    const resolutionNote = input.note
      ? `${input.reasonCode}: ${input.note}`
      : input.reasonCode;
    for (const report of openReports) {
      const notified: ResolutionNotifiedParty[] = [];
      if (report.reporterId && report.reporterId !== input.actorId) {
        notified.push('reporter');
      }
      report.status = ReportStatus.Resolved;
      report.resolvedAt = resolvedAt;
      report.resolutionActorId = input.actorId;
      report.resolutionAction = CINEMA_AUDIT_ACTIONS.titleTakenDown;
      report.resolutionDuration = null;
      report.resolutionNote = resolutionNote;
      report.resolutionNotified = notified;
    }
    return { kind: 'resolved', reports: await manager.save(openReports) };
  }

  /**
   * One receipt per reachable reporter, exactly as `ModerationService` sends
   * it: which of their reports reached an outcome (their first report in
   * `reports` when they filed several), and nothing about the film or its
   * credits. Anonymous reports and the acting staff member get none.
   * Post-commit and best effort: one failed receipt never stops the others.
   */
  async notifyReportersBestEffort(
    reports: readonly Report[],
    actorId: string,
  ): Promise<void> {
    const firstReportByReporter = new Map<string, Report>();
    for (const report of reports) {
      if (
        report.reporterId &&
        report.reporterId !== actorId &&
        !firstReportByReporter.has(report.reporterId)
      ) {
        firstReportByReporter.set(report.reporterId, report);
      }
    }
    for (const [reporterId, report] of firstReportByReporter) {
      try {
        await this.notifications.create(
          reporterId,
          NotificationType.ReportResolved,
          {
            source: 'report',
            reportId: report.id,
            reference: formatReportReference(report),
            subjectType: report.subjectType,
            outcome: report.status,
          },
        );
      } catch {
        // Intentionally ignored: the takedown and the resolutions committed.
      }
    }
  }
}
