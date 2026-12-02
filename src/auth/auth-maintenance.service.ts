import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { deleteInBatches } from '../common/batched-delete';
import { reportBackgroundError } from '../common/report-background-error';
import { RefreshToken } from './entities/refresh-token.entity';
import { EmailSignInChallenge } from './email-code/email-sign-in-challenge.entity';
import { EMAIL_CODE_RETENTION_AFTER_EXPIRY_MS } from './email-code/email-code.constants';

@Injectable()
export class AuthMaintenanceService {
  private readonly logger = new Logger(AuthMaintenanceService.name);

  constructor(
    @InjectRepository(RefreshToken)
    private readonly refreshTokens: Repository<RefreshToken>,
    private readonly config: ConfigService,
    @InjectRepository(EmailSignInChallenge)
    private readonly emailChallenges: Repository<EmailSignInChallenge>,
  ) {}

  /**
   * Rows are kept for a grace window after they stop being usable (so reuse
   * detection and audit still work briefly), then purged.
   *
   * The window is DERIVED from `JWT_REFRESH_TTL`. A hardcoded 30 days once
   * deleted rows a `JWT_REFRESH_TTL=90d` deployment still considered valid,
   * turning a legitimate refresh into a forced sign-out. One refresh lifetime
   * past expiry/revocation is long enough for reuse detection to still catch a
   * replayed token.
   */
  private retentionMs(): number {
    return this.config.getOrThrow<number>('auth.jwtRefreshTtlMs');
  }

  /**
   * Batch shape shared with the other retention sweeps (`retention.batchSize`
   * rows per DELETE, at most `retention.maxBatchesPerRun` DELETEs per run).
   * Whatever a capped run leaves behind is picked up by the next tick.
   */
  private batchOptions(): { batchSize: number; maxBatches: number } {
    return {
      batchSize: this.config.get<number>('retention.batchSize', 1000),
      maxBatches: this.config.get<number>('retention.maxBatchesPerRun', 50),
    };
  }

  /**
   * Daily purge of dead refresh-token rows: anything that expired, or was
   * revoked, more than one refresh lifetime ago (see `retentionMs`).
   * `revoked_at < cutoff` implicitly excludes NULLs (live tokens), and
   * expired-but-never-revoked rows are caught by the `expires_at` clause.
   * Column names are the snake_case DB names.
   *
   * ENG-728: the purge runs through `deleteInBatches`, so each statement
   * removes a bounded number of rows and holds its locks briefly. The
   * candidate subselect reads `IDX_refresh_tokens_expires_at` and the partial
   * `IDX_refresh_tokens_revoked_at`, and every deleted row fires the
   * self-referencing `replaced_by` FK (ON DELETE SET NULL), which the partial
   * `IDX_refresh_tokens_replaced_by` serves (migration 1841560000000).
   *
   * Single-instance job: the app runs one scheduler, and the batched delete is
   * idempotent, so an overlapping tick only removes rows that still match.
   */
  @Cron(CronExpression.EVERY_DAY_AT_MIDNIGHT)
  async purgeExpiredRefreshTokens(): Promise<void> {
    // @nestjs/schedule does not wrap handlers, so an escaping rejection becomes
    // an unhandledRejection, which can take the process down. A transient DB
    // blip must not restart the server; the failure is reported to Sentry and
    // the next run picks up whatever this one missed.
    try {
      const cutoff = new Date(Date.now() - this.retentionMs());
      const removed = await deleteInBatches(
        this.refreshTokens,
        '(expires_at < :cutoff OR revoked_at < :cutoff)',
        { cutoff },
        this.batchOptions(),
      );
      if (removed > 0) {
        this.logger.log(`Purged ${removed} expired/revoked refresh token(s)`);
      }
    } catch (err) {
      reportBackgroundError(this.logger, 'refresh-token-purge', err);
    }
  }

  /**
   * Hourly purge of sign-in code challenges that expired more than the
   * retention window ago. The window keeps every row the 24-hour per-address
   * caps in `EmailCodeService` still count. Deletes run in batches through
   * `deleteInBatches` (read through `IDX_email_sign_in_challenges_expires_at`).
   * Only the count is logged, and a failure is reported to Sentry.
   */
  @Cron(CronExpression.EVERY_HOUR)
  async purgeExpiredEmailCodeChallenges(): Promise<void> {
    try {
      const cutoff = new Date(
        Date.now() - EMAIL_CODE_RETENTION_AFTER_EXPIRY_MS,
      );
      const removed = await deleteInBatches(
        this.emailChallenges,
        'expires_at < :cutoff',
        { cutoff },
        this.batchOptions(),
      );
      if (removed > 0) {
        this.logger.log(`Purged ${removed} expired sign-in code challenge(s)`);
      }
    } catch (err) {
      reportBackgroundError(this.logger, 'email-code-challenge-purge', err);
    }
  }
}
