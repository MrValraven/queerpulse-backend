import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import { DataSource } from 'typeorm';
import { reportBackgroundError } from '../common/report-background-error';
import { QUIZSHOW_LIMITS } from './quizshow.contract';
import { QuizshowRuntimeService } from './quizshow-runtime.service';

const MILLISECONDS_PER_DAY = 24 * 60 * 60 * 1000;

type QuizshowPurgeTable = 'quizshow_votes' | 'quizshow_answers';

/**
 * Pulse Live retention. Answers and votes go 30 days after their session
 * ended; abandoned sessions and finished practice sessions go whole after the
 * same 30 days (players, teams and everything else cascade), because neither
 * keeps results. Players, teams and results of finished scored sessions stay
 * for as long as the session keeps its results, and the host corrections
 * (`answer_key_overrides`, which hold typed answer text) are cleared on every
 * session that ended before the same cutoff.
 *
 * The daily sweep also abandons idle open sessions through the runtime and
 * drops lobby opens older than a day: the rate limit only reads the last
 * hour, and a member who never opens another lobby never prunes their own.
 * Single-replica job like every neighbouring cron; both steps catch and log
 * the count or the error code, and never throw, because an escaping rejection
 * from a scheduled handler becomes an unhandledRejection. Logs carry counts
 * and error codes only; payloads and names stay out of them.
 */
@Injectable()
export class QuizshowRetentionService {
  private readonly logger = new Logger(QuizshowRetentionService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly config: ConfigService,
    private readonly runtime: QuizshowRuntimeService,
  ) {}

  // 06:00, the first free hour after the 01:00 to 05:00 retention jobs.
  @Cron(CronExpression.EVERY_DAY_AT_6AM)
  async runDailySweep(): Promise<void> {
    try {
      await this.abandonIdleSessions();
      await this.purgeExpiredPlays();
      await this.sweepLobbyOpens();
    } catch (error: unknown) {
      reportBackgroundError(
        this.logger,
        'quizshow-retention-daily-sweep',
        error,
        { logErrorClassOnly: true },
      );
    }
  }

  /** Lobby opens older than a day, in batches; logs the count only. */
  async sweepLobbyOpens(): Promise<void> {
    try {
      const batchSize = this.config.get<number>('retention.batchSize', 1000);
      const maxBatches = this.config.get<number>(
        'retention.maxBatchesPerRun',
        50,
      );
      const cutoff = new Date(Date.now() - MILLISECONDS_PER_DAY);
      const lobbyOpensDeleted = await this.deleteInBatches(
        `WITH "deleted" AS (
           DELETE FROM "quizshow_lobby_opens"
           WHERE "id" IN (
             SELECT "id" FROM "quizshow_lobby_opens"
             WHERE "opened_at" < $1
             LIMIT $2
           )
           RETURNING 1
         )
         SELECT count(*)::int AS deleted_count FROM "deleted"`,
        cutoff,
        batchSize,
        maxBatches,
      );
      if (lobbyOpensDeleted > 0) {
        this.logger.log(
          `Pulse Live retention removed ${lobbyOpensDeleted} lobby open(s)`,
        );
      }
    } catch (error: unknown) {
      reportBackgroundError(
        this.logger,
        'quizshow-retention-lobby-opens',
        error,
        { logErrorClassOnly: true },
      );
    }
  }

  async abandonIdleSessions(): Promise<void> {
    try {
      const abandonedCount = await this.runtime.sweepIdleSessions(Date.now());
      if (abandonedCount > 0) {
        this.logger.log(
          `Pulse Live abandoned ${abandonedCount} idle session(s)`,
        );
      }
    } catch (error: unknown) {
      reportBackgroundError(
        this.logger,
        'quizshow-retention-idle-sessions',
        error,
        { logErrorClassOnly: true },
      );
    }
  }

  async purgeExpiredPlays(): Promise<void> {
    try {
      const batchSize = this.config.get<number>('retention.batchSize', 1000);
      const maxBatches = this.config.get<number>(
        'retention.maxBatchesPerRun',
        50,
      );
      const cutoff = new Date(
        Date.now() - QUIZSHOW_LIMITS.retentionDays * MILLISECONDS_PER_DAY,
      );
      const votesDeleted = await this.deleteAnswerTableRows(
        'quizshow_votes',
        cutoff,
        batchSize,
        maxBatches,
      );
      const answersDeleted = await this.deleteAnswerTableRows(
        'quizshow_answers',
        cutoff,
        batchSize,
        maxBatches,
      );
      const sessionsDeleted = await this.deleteInBatches(
        `WITH "deleted" AS (
           DELETE FROM "quizshow_sessions"
           WHERE "id" IN (
             SELECT "id" FROM "quizshow_sessions"
             WHERE ("status" = 'abandoned' OR ("status" = 'finished' AND "is_practice"))
               AND "ended_at" < $1
             LIMIT $2
           )
           RETURNING 1
         )
         SELECT count(*)::int AS deleted_count FROM "deleted"`,
        cutoff,
        batchSize,
        maxBatches,
      );
      // The finish write clears the corrections; this pass reaches the
      // sessions that ended before it did, and any that still hold some.
      const overridesCleared = await this.deleteInBatches(
        `WITH "cleared" AS (
           UPDATE "quizshow_sessions"
           SET "answer_key_overrides" = '{}'::jsonb
           WHERE "id" IN (
             SELECT "id" FROM "quizshow_sessions"
             WHERE "ended_at" < $1
               AND "answer_key_overrides" <> '{}'::jsonb
             LIMIT $2
           )
           RETURNING 1
         )
         SELECT count(*)::int AS deleted_count FROM "cleared"`,
        cutoff,
        batchSize,
        maxBatches,
      );
      if (
        votesDeleted + answersDeleted + sessionsDeleted + overridesCleared >
        0
      ) {
        this.logger.log(
          `Pulse Live retention removed ${votesDeleted} vote(s), ${answersDeleted} answer(s) and ${sessionsDeleted} abandoned or practice session(s), and cleared the host corrections of ${overridesCleared} session(s)`,
        );
      }
    } catch (error: unknown) {
      reportBackgroundError(
        this.logger,
        'quizshow-retention-expired-plays',
        error,
        { logErrorClassOnly: true },
      );
    }
  }

  /** Votes and answers of sessions that ended before the cutoff, whatever their final status. */
  private deleteAnswerTableRows(
    table: QuizshowPurgeTable,
    cutoff: Date,
    batchSize: number,
    maxBatches: number,
  ): Promise<number> {
    return this.deleteInBatches(
      `WITH "deleted" AS (
         DELETE FROM "${table}"
         WHERE "id" IN (
           SELECT "row"."id" FROM "${table}" "row"
           JOIN "quizshow_sessions" "session" ON "session"."id" = "row"."session_id"
           WHERE "session"."ended_at" < $1
           LIMIT $2
         )
         RETURNING 1
       )
       SELECT count(*)::int AS deleted_count FROM "deleted"`,
      cutoff,
      batchSize,
      maxBatches,
    );
  }

  /**
   * Runs one batched statement until a batch comes back short. Every
   * statement reports its row count as `deleted_count`, the cleared
   * corrections pass included.
   */
  private async deleteInBatches(
    statement: string,
    cutoff: Date,
    batchSize: number,
    maxBatches: number,
  ): Promise<number> {
    let totalDeleted = 0;
    for (let batchIndex = 0; batchIndex < maxBatches; batchIndex += 1) {
      const rows: { deleted_count: number }[] = await this.dataSource.query(
        statement,
        [cutoff, batchSize],
      );
      const deletedCount = rows[0]?.deleted_count ?? 0;
      totalDeleted += deletedCount;
      if (deletedCount < batchSize) break;
    }
    return totalDeleted;
  }
}
