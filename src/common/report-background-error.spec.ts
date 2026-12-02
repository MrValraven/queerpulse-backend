// The tests assert what reaches Sentry, so the SDK is replaced with a spy.
jest.mock('@sentry/node', () => ({ captureException: jest.fn() }));

import * as Sentry from '@sentry/node';
import { reportBackgroundError } from './report-background-error';

const mockedCaptureException = Sentry.captureException as jest.Mock;

describe('reportBackgroundError', () => {
  beforeEach(() => {
    mockedCaptureException.mockReset();
  });

  it('logs the job name with the stack and reports the error tagged with the job', () => {
    const logger = { error: jest.fn() };
    const error = new Error('connection reset');

    reportBackgroundError(logger, 'refresh-token-purge', error);

    expect(logger.error).toHaveBeenCalledTimes(1);
    const [line] = logger.error.mock.calls[0] as [string];
    expect(line.startsWith('refresh-token-purge failed: ')).toBe(true);
    expect(line).toContain('connection reset');
    expect(mockedCaptureException).toHaveBeenCalledWith(error, {
      tags: { background_job: 'refresh-token-purge' },
    });
  });

  it('logs a non-Error value as a string', () => {
    const logger = { error: jest.fn() };

    reportBackgroundError(logger, 'email-code-challenge-purge', 'boom');

    expect(logger.error).toHaveBeenCalledWith(
      'email-code-challenge-purge failed: boom',
    );
  });

  it('logs only the error class name when asked, and still reports the full error', () => {
    const logger = { error: jest.fn() };
    const error = new TypeError('secret detail');

    reportBackgroundError(logger, 'community-badge-sweep', error, {
      logErrorClassOnly: true,
    });

    expect(logger.error).toHaveBeenCalledWith(
      'community-badge-sweep failed: TypeError',
    );
    const [line] = logger.error.mock.calls[0] as [string];
    expect(line).not.toContain('secret detail');
    expect(mockedCaptureException).toHaveBeenCalledWith(error, {
      tags: { background_job: 'community-badge-sweep' },
    });
  });

  it('logs the typeof of a non-Error value when only the class is asked for', () => {
    const logger = { error: jest.fn() };

    reportBackgroundError(logger, 'vj-on-library-changed', 'secret detail', {
      logErrorClassOnly: true,
    });

    expect(logger.error).toHaveBeenCalledWith(
      'vj-on-library-changed failed: string',
    );
  });

  it('keeps the message in the log line by default', () => {
    const logger = { error: jest.fn() };

    reportBackgroundError(
      logger,
      'refresh-token-purge',
      new TypeError('secret detail'),
      {},
    );

    const [line] = logger.error.mock.calls[0] as [string];
    expect(line).toContain('secret detail');
  });

  it('sends only the job tag, with no extra data from the error', () => {
    const logger = { error: jest.fn() };
    const error = Object.assign(new Error('duplicate key'), {
      parameters: ['member@example.com'],
    });

    reportBackgroundError(logger, 'retention-sweep', error);

    const [, context] = mockedCaptureException.mock.calls[0] as [
      unknown,
      Record<string, unknown>,
    ];
    expect(Object.keys(context)).toEqual(['tags']);
  });

  it('never throws when the Sentry capture throws', () => {
    const logger = { error: jest.fn() };
    mockedCaptureException.mockImplementation(() => {
      throw new Error('sentry down');
    });

    expect(() =>
      reportBackgroundError(logger, 'refresh-token-purge', new Error('x')),
    ).not.toThrow();
    expect(logger.error).toHaveBeenCalledTimes(1);
  });
});
