import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { DataSource } from 'typeorm';
import { reportBackgroundError } from '../common/report-background-error';
import { NotificationType } from '../notifications/entities/notification.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { UserStatus } from '../users/entities/user.entity';
import {
  CINEMA_SUBMISSION_DECIDED,
  CinemaSubmissionDecidedEvent,
} from './cinema.events';

/**
 * `$1` a submission. One row only while the status still reads accepted or
 * declined and the submitter's account is active, so a submission that moved
 * on (withdrawn, reopened) or an inactive account sends nothing. The screener
 * URL and the notes are never selected.
 */
export const CINEMA_SUBMISSION_DECIDED_ALERT_SQL = `SELECT "submission"."id" AS "submission_id",
       "submission"."submitter_user_id" AS "user_id",
       "submission"."title" AS "film_title",
       "submission"."status" AS "decision"
  FROM "cinema_submissions" "submission"
 INNER JOIN "users" "submitter_account" ON "submitter_account"."id" = "submission"."submitter_user_id"
 WHERE "submission"."id" = $1
   AND "submission"."status" IN ('accepted', 'declined')
   AND "submitter_account"."status" = '${UserStatus.Active}'`;

interface SubmissionAlertRow {
  submission_id: string;
  user_id: string;
  film_title: string;
  decision: string;
}

/**
 * Tells the submitter their film was accepted or declined. Post-commit and
 * best effort. The payload is the submission id, the film title and the
 * decision; the staff member who decided and the decision note stay out.
 */
@Injectable()
export class CinemaSubmissionAlertsListener {
  private readonly logger = new Logger(CinemaSubmissionAlertsListener.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly notifications: NotificationsService,
  ) {}

  @OnEvent(CINEMA_SUBMISSION_DECIDED)
  async onSubmissionDecided(
    event: CinemaSubmissionDecidedEvent,
  ): Promise<void> {
    try {
      const rows: SubmissionAlertRow[] = await this.dataSource.query(
        CINEMA_SUBMISSION_DECIDED_ALERT_SQL,
        [event.submissionId],
      );
      const submission = rows.at(0);
      if (!submission) {
        return;
      }
      await this.notifications.createForRecipients(
        [submission.user_id],
        NotificationType.CinemaSubmissionDecided,
        {
          submissionId: submission.submission_id,
          filmTitle: submission.film_title,
          decision: submission.decision,
        },
      );
    } catch (error) {
      reportBackgroundError(
        this.logger,
        'cinema-submission-decided-alert',
        error,
      );
    }
  }
}
