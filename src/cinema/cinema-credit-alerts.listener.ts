import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { DataSource } from 'typeorm';
import { reportBackgroundError } from '../common/report-background-error';
import { NotificationType } from '../notifications/entities/notification.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { UserStatus } from '../users/entities/user.entity';
import {
  linkableCinemaPersonaSql,
  visibleCinemaTitleSql,
} from './cinema-visibility';
import {
  CINEMA_CREDITS_VISIBLE,
  CinemaCreditsVisibleEvent,
} from './cinema.events';

/**
 * `$1` a credit. One row while the film is visible and the credited persona
 * is listenable, so a credit taken down, unpublished or put out of reach
 * before the listener ran sends nothing. No member column is read.
 */
export const CINEMA_CREDIT_ALERT_SQL = `SELECT "credit"."id" AS "credit_id",
       "credit"."role" AS "role",
       "title"."slug" AS "title_slug",
       "title"."title" AS "film_title",
       "persona"."id" AS "persona_id",
       COALESCE(NULLIF(btrim("persona"."display_name"), ''), "persona"."handle") AS "persona_name"
  FROM "cinema_title_credits" "credit"
 INNER JOIN "cinema_titles" "title" ON "title"."id" = "credit"."title_id"
 INNER JOIN "subprofiles" "persona" ON "persona"."id" = "credit"."persona_id"
 WHERE "credit"."id" = $1
   AND ${visibleCinemaTitleSql('title')}
   AND ${linkableCinemaPersonaSql('persona')}`;

/** `$1` a persona. Every member of it with an active account, so every owner
 *  can answer a credit; no Cinema grant is needed. */
export const CINEMA_CREDIT_RECIPIENTS_SQL = `SELECT "persona_member"."user_id" AS "user_id"
  FROM "subprofile_members" "persona_member"
 INNER JOIN "users" "member_account" ON "member_account"."id" = "persona_member"."user_id"
 WHERE "persona_member"."subprofile_id" = $1
   AND "member_account"."status" = '${UserStatus.Active}'
 ORDER BY "persona_member"."user_id" ASC`;

interface CreditAlertRow {
  credit_id: string;
  role: string;
  title_slug: string;
  film_title: string;
  persona_id: string;
  persona_name: string;
}

/**
 * Tells the owners of a credited persona their persona is credited on a film.
 * Post-commit and best effort: the credit rows were stamped in the publish,
 * restore or link transaction, so one failure logs and the rest still send.
 * The notification has no acting member, since staff publishing a film is
 * not a member action to block-filter against.
 */
@Injectable()
export class CinemaCreditAlertsListener {
  private readonly logger = new Logger(CinemaCreditAlertsListener.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly notifications: NotificationsService,
  ) {}

  @OnEvent(CINEMA_CREDITS_VISIBLE)
  async onCreditsVisible(event: CinemaCreditsVisibleEvent): Promise<void> {
    for (const creditId of event.creditIds) {
      try {
        await this.notifyCredit(creditId);
      } catch (error) {
        reportBackgroundError(this.logger, 'cinema-credit-alert', error);
      }
    }
  }

  private async notifyCredit(creditId: string): Promise<void> {
    const rows: CreditAlertRow[] = await this.dataSource.query(
      CINEMA_CREDIT_ALERT_SQL,
      [creditId],
    );
    const credit = rows.at(0);
    if (!credit) {
      return;
    }
    const recipientRows: { user_id: string }[] = await this.dataSource.query(
      CINEMA_CREDIT_RECIPIENTS_SQL,
      [credit.persona_id],
    );
    if (recipientRows.length === 0) {
      return;
    }
    await this.notifications.createForRecipients(
      recipientRows.map((row) => row.user_id),
      NotificationType.CinemaCredited,
      {
        creditId: credit.credit_id,
        titleSlug: credit.title_slug,
        filmTitle: credit.film_title,
        role: credit.role,
        subprofileId: credit.persona_id,
        personaName: credit.persona_name,
      },
    );
  }
}
