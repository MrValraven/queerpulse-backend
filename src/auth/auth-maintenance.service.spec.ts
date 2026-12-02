jest.mock('@sentry/node', () => ({ captureException: jest.fn() }));

import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as Sentry from '@sentry/node';
import { Repository } from 'typeorm';
import { AuthMaintenanceService } from './auth-maintenance.service';
import { RefreshToken } from './entities/refresh-token.entity';
import { EmailSignInChallenge } from './email-code/email-sign-in-challenge.entity';

const mockedCaptureException = Sentry.captureException as jest.Mock;

/**
 * Chainable stand-in for the batched `DELETE ... WHERE id IN (SELECT ...)`
 * builder `deleteInBatches` runs. `execute` resolves each batch's affected row
 * count in order, then 0.
 */
interface DeleteQueryMock {
  delete: jest.Mock;
  from: jest.Mock;
  where: jest.Mock;
  execute: jest.Mock;
}

function makeRepository(tableName: string, affectedPerBatch: number[]) {
  const query = {} as DeleteQueryMock;
  const self = (): DeleteQueryMock => query;
  query.delete = jest.fn(self);
  query.from = jest.fn(self);
  query.where = jest.fn(self);
  query.execute = jest.fn().mockResolvedValue({ affected: 0 });
  for (const affected of affectedPerBatch) {
    query.execute.mockResolvedValueOnce({ affected });
  }
  const repository = {
    metadata: { tableName, primaryColumns: [{ databaseName: 'id' }] },
    target: tableName,
    createQueryBuilder: jest.fn(() => query),
  };
  return { repository, query };
}

// `getOrThrow` answers the refresh TTL (the retention window); `get` answers
// the shared retention batch settings with their defaults unless overridden.
function buildConfig(
  refreshTtlMs: number,
  values: Record<string, number> = {},
): ConfigService {
  return {
    getOrThrow: jest.fn().mockReturnValue(refreshTtlMs),
    get: jest.fn((key: string, fallback: number) => values[key] ?? fallback),
  } as unknown as ConfigService;
}

type WhereCall = [string, Record<string, unknown>];

describe('AuthMaintenanceService.purgeExpiredRefreshTokens', () => {
  const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

  beforeEach(() => {
    mockedCaptureException.mockReset();
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function buildService(
    repository: ReturnType<typeof makeRepository>['repository'],
    config: ConfigService = buildConfig(THIRTY_DAYS_MS),
  ) {
    return new AuthMaintenanceService(
      repository as unknown as Repository<RefreshToken>,
      config,
      {} as unknown as Repository<EmailSignInChallenge>,
    );
  }

  it('deletes rows expired OR revoked more than one refresh lifetime ago, in batches', async () => {
    const { repository, query } = makeRepository('refresh_tokens', [4]);
    const service = buildService(repository);

    await service.purgeExpiredRefreshTokens();

    expect(query.from).toHaveBeenCalledWith('refresh_tokens');
    const [whereSql, parameters] = query.where.mock.calls[0] as WhereCall;
    // Snake_case column names inside the batched primary-key subselect.
    expect(whereSql).toContain(
      'FROM "refresh_tokens" WHERE (expires_at < :cutoff OR revoked_at < :cutoff) LIMIT :retentionBatchSize',
    );
    expect(parameters.retentionBatchSize).toBe(1000);
    // 4 rows is under one batch, so the loop stops after the first DELETE.
    expect(query.execute).toHaveBeenCalledTimes(1);

    const cutoff = parameters.cutoff as Date;
    const ageMs = Date.now() - cutoff.getTime();
    // Allow a little slack for test execution time.
    expect(ageMs).toBeGreaterThanOrEqual(THIRTY_DAYS_MS - 5_000);
    expect(ageMs).toBeLessThanOrEqual(THIRTY_DAYS_MS + 5_000);
  });

  it('keeps deleting while batches come back full and logs the total removed', async () => {
    const { repository, query } = makeRepository('refresh_tokens', [2, 2, 1]);
    const config = buildConfig(THIRTY_DAYS_MS, { 'retention.batchSize': 2 });
    const logSpy = jest.spyOn(Logger.prototype, 'log');
    const service = buildService(repository, config);

    await service.purgeExpiredRefreshTokens();

    expect(query.execute).toHaveBeenCalledTimes(3);
    expect(logSpy).toHaveBeenCalledWith(
      'Purged 5 expired/revoked refresh token(s)',
    );
  });

  it('stops at the configured batch cap', async () => {
    const { repository, query } = makeRepository('refresh_tokens', [2, 2, 2]);
    const config = buildConfig(THIRTY_DAYS_MS, {
      'retention.batchSize': 2,
      'retention.maxBatchesPerRun': 2,
    });
    const service = buildService(repository, config);

    await service.purgeExpiredRefreshTokens();

    expect(query.execute).toHaveBeenCalledTimes(2);
  });

  it('tracks a non-default JWT_REFRESH_TTL', async () => {
    const { repository, query } = makeRepository('refresh_tokens', [1]);
    const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
    const service = buildService(repository, buildConfig(sevenDaysMs));

    await service.purgeExpiredRefreshTokens();

    const [, parameters] = query.where.mock.calls[0] as WhereCall;
    const ageMs = Date.now() - (parameters.cutoff as Date).getTime();
    expect(ageMs).toBeGreaterThanOrEqual(sevenDaysMs - 5_000);
    expect(ageMs).toBeLessThanOrEqual(sevenDaysMs + 5_000);
  });

  it('does not throw when there is nothing to purge', async () => {
    const { repository } = makeRepository('refresh_tokens', [0]);
    const service = buildService(repository);
    await expect(service.purgeExpiredRefreshTokens()).resolves.toBeUndefined();
  });

  it('reports a failed purge to Sentry under the refresh-token-purge job and does not throw', async () => {
    const { repository, query } = makeRepository('refresh_tokens', []);
    const failure = new Error('connection reset');
    query.execute.mockReset().mockRejectedValue(failure);
    const errorSpy = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const service = buildService(repository);

    await expect(service.purgeExpiredRefreshTokens()).resolves.toBeUndefined();

    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('refresh-token-purge failed: '),
    );
    expect(mockedCaptureException).toHaveBeenCalledWith(failure, {
      tags: { background_job: 'refresh-token-purge' },
    });
  });
});

describe('AuthMaintenanceService.purgeExpiredEmailCodeChallenges', () => {
  function buildService(
    repository: ReturnType<typeof makeRepository>['repository'],
  ) {
    return new AuthMaintenanceService(
      {} as unknown as Repository<RefreshToken>,
      buildConfig(0),
      repository as unknown as Repository<EmailSignInChallenge>,
    );
  }

  beforeEach(() => {
    mockedCaptureException.mockReset();
    jest.useFakeTimers().setSystemTime(new Date('2026-10-26T12:00:00Z'));
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('deletes challenges whose expiry is more than 24 hours old, in batches', async () => {
    const { repository, query } = makeRepository(
      'email_sign_in_challenges',
      [2],
    );
    const service = buildService(repository);

    await service.purgeExpiredEmailCodeChallenges();

    expect(query.from).toHaveBeenCalledWith('email_sign_in_challenges');
    const [whereSql, parameters] = query.where.mock.calls[0] as WhereCall;
    expect(whereSql).toContain(
      'FROM "email_sign_in_challenges" WHERE expires_at < :cutoff LIMIT :retentionBatchSize',
    );
    expect(parameters).toEqual({
      cutoff: new Date('2026-10-25T12:00:00Z'),
      retentionBatchSize: 1000,
    });
    expect(query.execute).toHaveBeenCalledTimes(1);
  });

  it('logs only the count', async () => {
    const { repository } = makeRepository('email_sign_in_challenges', [3]);
    const service = buildService(repository);
    const logSpy = jest
      .spyOn(Logger.prototype, 'log')
      .mockImplementation(() => undefined);

    await service.purgeExpiredEmailCodeChallenges();

    expect(logSpy).toHaveBeenCalledWith(
      'Purged 3 expired sign-in code challenge(s)',
    );
  });

  it('reports a failed delete to Sentry under the email-code-challenge-purge job and does not throw', async () => {
    const { repository, query } = makeRepository(
      'email_sign_in_challenges',
      [],
    );
    const failure = new Error('connection reset');
    query.execute.mockReset().mockRejectedValue(failure);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const service = buildService(repository);

    await expect(
      service.purgeExpiredEmailCodeChallenges(),
    ).resolves.toBeUndefined();
    expect(mockedCaptureException).toHaveBeenCalledWith(failure, {
      tags: { background_job: 'email-code-challenge-purge' },
    });
  });
});
