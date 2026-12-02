// The quiet-path tests assert whether Sentry was called, which a bare import
// cannot show without a spy. Same module mock `ws-exception.filter.spec.ts` uses.
jest.mock('@sentry/node', () => ({ captureException: jest.fn() }));

import {
  ArgumentsHost,
  ForbiddenException,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import * as Sentry from '@sentry/node';
import { QueryFailedError } from 'typeorm';
import { AllExceptionsFilter } from './all-exceptions.filter';
import { codedErrorBody } from './coded-error';

const mockedCaptureException = Sentry.captureException as jest.Mock;

describe('AllExceptionsFilter', () => {
  const originalSentryDsn = process.env.SENTRY_DSN;
  let filter: AllExceptionsFilter;
  let loggerError: jest.SpyInstance;

  /** Runs the filter against a fake HTTP response and returns what it sent. */
  function sentResponse(exception: unknown): {
    status: number;
    body: Record<string, unknown>;
  } {
    const json = jest.fn();
    const status = jest.fn().mockReturnValue({ json });
    const host = {
      getType: () => 'http',
      switchToHttp: () => ({ getResponse: () => ({ status, json }) }),
    } as unknown as ArgumentsHost;

    filter.catch(exception, host);

    expect(status).toHaveBeenCalledTimes(1);
    expect(json).toHaveBeenCalledTimes(1);
    return {
      status: (status.mock.calls as [number][])[0]![0],
      body: (json.mock.calls as [Record<string, unknown>][])[0]![0],
    };
  }

  /** What body-parser throws for an oversized body (an http-errors error). */
  function bodyParserTooLargeError(): Error {
    return Object.assign(new Error('request entity too large'), {
      status: 413,
      statusCode: 413,
      type: 'entity.too.large',
      expose: true,
    });
  }

  beforeEach(() => {
    process.env.SENTRY_DSN = 'https://public@example.ingest.sentry.io/1';
    filter = new AllExceptionsFilter({} as never);
    loggerError = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    mockedCaptureException.mockClear();
    // String-body and non-HTTP errors defer to Nest's default handling, which
    // needs a real HTTP adapter; the spec only cares that the filter reached it.
    jest
      .spyOn(BaseExceptionFilter.prototype, 'catch')
      .mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (originalSentryDsn === undefined) {
      delete process.env.SENTRY_DSN;
    } else {
      process.env.SENTRY_DSN = originalSentryDsn;
    }
  });

  describe('a body-parser 413', () => {
    it('answers 413 with the PAYLOAD_TOO_LARGE code and the original message', () => {
      const { status, body } = sentResponse(bodyParserTooLargeError());

      expect(status).toBe(413);
      expect(body).toEqual({
        statusCode: 413,
        error: 'Payload Too Large',
        code: 'PAYLOAD_TOO_LARGE',
        message: 'request entity too large',
      });
    });

    it('is not logged at error level and not sent to Sentry', () => {
      sentResponse(bodyParserTooLargeError());

      expect(loggerError).not.toHaveBeenCalled();
      expect(mockedCaptureException).not.toHaveBeenCalled();
    });

    it('is recognised by status alone, without the type field', () => {
      const { status, body } = sentResponse(
        Object.assign(new Error('too big'), { status: 413 }),
      );

      expect(status).toBe(413);
      expect(body.code).toBe('PAYLOAD_TOO_LARGE');
      expect(body.message).toBe('too big');
    });

    it('is recognised by the entity.too.large type alone', () => {
      const { status, body } = sentResponse(
        Object.assign(new Error('too big'), { type: 'entity.too.large' }),
      );

      expect(status).toBe(413);
      expect(body.code).toBe('PAYLOAD_TOO_LARGE');
    });
  });

  describe('other body-parser rejections', () => {
    /** An http-errors error the way body-parser and raw-body build one. */
    function bodyParserError(
      status: number,
      message: string,
      extraFields: Record<string, unknown> = {},
    ): Error {
      return Object.assign(new Error(message), {
        status,
        statusCode: status,
        expose: status < 500,
        ...extraFields,
      });
    }

    it('answers 415 BODY_UNSUPPORTED_ENCODING for encoding.unsupported, quietly', () => {
      const { status, body } = sentResponse(
        bodyParserError(415, 'unsupported content encoding "snappy"', {
          encoding: 'snappy',
          type: 'encoding.unsupported',
        }),
      );

      expect(status).toBe(415);
      expect(body).toEqual({
        statusCode: 415,
        error: 'Unsupported Media Type',
        code: 'BODY_UNSUPPORTED_ENCODING',
        message:
          'The request body uses a content encoding this server does not accept',
      });
      expect(loggerError).not.toHaveBeenCalled();
      expect(mockedCaptureException).not.toHaveBeenCalled();
    });

    it('answers 415 BODY_UNSUPPORTED_CHARSET for charset.unsupported', () => {
      const { status, body } = sentResponse(
        bodyParserError(415, 'unsupported charset "KOI9"', {
          charset: 'koi9',
          type: 'charset.unsupported',
        }),
      );

      expect(status).toBe(415);
      expect(body.code).toBe('BODY_UNSUPPORTED_CHARSET');
    });

    it('answers 400 BODY_ABORTED for request.aborted, quietly', () => {
      const { status, body } = sentResponse(
        bodyParserError(400, 'request aborted', {
          code: 'ECONNABORTED',
          type: 'request.aborted',
        }),
      );

      expect(status).toBe(400);
      expect(body.code).toBe('BODY_ABORTED');
      expect(body.error).toBe('Bad Request');
      expect(loggerError).not.toHaveBeenCalled();
      expect(mockedCaptureException).not.toHaveBeenCalled();
    });

    it('answers 400 BODY_SIZE_MISMATCH for request.size.invalid', () => {
      const { status, body } = sentResponse(
        bodyParserError(400, 'request size did not match content length', {
          type: 'request.size.invalid',
        }),
      );

      expect(status).toBe(400);
      expect(body.code).toBe('BODY_SIZE_MISMATCH');
    });

    it('answers 400 BODY_DECOMPRESSION_FAILED for a corrupt gzip body, quietly', () => {
      // A zlib error has no `type`; body-parser wraps it with createError(400).
      const { status, body } = sentResponse(
        bodyParserError(400, 'incorrect header check', {
          errno: -3,
          code: 'Z_DATA_ERROR',
        }),
      );

      expect(status).toBe(400);
      expect(body.code).toBe('BODY_DECOMPRESSION_FAILED');
      expect(loggerError).not.toHaveBeenCalled();
      expect(mockedCaptureException).not.toHaveBeenCalled();
    });

    it('answers 400 BODY_MALFORMED for entity.parse.failed without quoting the body', () => {
      const { status, body } = sentResponse(
        bodyParserError(
          400,
          'Unexpected token \'s\', "secret-input" is not valid JSON',
          { body: 'secret-input', type: 'entity.parse.failed' },
        ),
      );

      expect(status).toBe(400);
      expect(body.code).toBe('BODY_MALFORMED');
      expect(JSON.stringify(body)).not.toContain('secret-input');
    });

    it('answers 413 BODY_TOO_MANY_PARAMETERS for parameters.too.many', () => {
      const { status, body } = sentResponse(
        bodyParserError(413, 'too many parameters', {
          type: 'parameters.too.many',
        }),
      );

      expect(status).toBe(413);
      expect(body.code).toBe('BODY_TOO_MANY_PARAMETERS');
    });

    it('answers BODY_REJECTED with the original 4xx status for an unmapped type', () => {
      const { status, body } = sentResponse(
        bodyParserError(403, 'signature mismatch', {
          type: 'entity.verify.failed',
        }),
      );

      expect(status).toBe(403);
      expect(body.code).toBe('BODY_REJECTED');
      expect(body.message).toContain('entity.verify.failed');
      expect(loggerError).not.toHaveBeenCalled();
      expect(mockedCaptureException).not.toHaveBeenCalled();
    });

    it('keeps a 500 body-parser error on the logged and reported error path', () => {
      const host = { getType: () => 'http' } as unknown as ArgumentsHost;

      filter.catch(
        bodyParserError(500, 'stream is not readable', {
          type: 'stream.not.readable',
        }),
        host,
      );

      expect(loggerError).toHaveBeenCalledTimes(1);
      expect(mockedCaptureException).toHaveBeenCalledTimes(1);
    });
  });

  describe('a Postgres 22P02 (invalid_text_representation)', () => {
    function queryFailedError(code: string, message: string): QueryFailedError {
      const driverError = Object.assign(new Error(message), { code });
      return new QueryFailedError(
        'SELECT * FROM "events" WHERE "id" = $1',
        ['abc'],
        driverError,
      );
    }

    it('answers 400 ID_INVALID for a bad uuid without echoing the input, quietly', () => {
      const { status, body } = sentResponse(
        queryFailedError('22P02', 'invalid input syntax for type uuid: "abc"'),
      );

      expect(status).toBe(400);
      expect(body).toEqual({
        statusCode: 400,
        error: 'Bad Request',
        code: 'ID_INVALID',
        message: 'An id in this request is not a valid id',
      });
      expect(JSON.stringify(body)).not.toContain('abc');
      expect(loggerError).not.toHaveBeenCalled();
      expect(mockedCaptureException).not.toHaveBeenCalled();
    });

    it('answers 400 INPUT_FORMAT_INVALID for a 22P02 on another type', () => {
      const { status, body } = sentResponse(
        queryFailedError(
          '22P02',
          'invalid input value for enum event_status: "type uuid"',
        ),
      );

      expect(status).toBe(400);
      expect(body.code).toBe('INPUT_FORMAT_INVALID');
      expect(mockedCaptureException).not.toHaveBeenCalled();
    });

    it('recognises a 22P02 carried only on driverError', () => {
      const wrapped = Object.assign(new Error('query failed'), {
        driverError: {
          code: '22P02',
          message: 'invalid input syntax for type uuid: "abc"',
        },
      });

      const { status, body } = sentResponse(wrapped);

      expect(status).toBe(400);
      expect(body.code).toBe('ID_INVALID');
    });

    it('keeps another QueryFailedError code (23505) on the 500 error path', () => {
      const host = { getType: () => 'http' } as unknown as ArgumentsHost;

      filter.catch(
        queryFailedError(
          '23505',
          'duplicate key value violates unique constraint "events_pkey"',
        ),
        host,
      );

      expect(loggerError).toHaveBeenCalledTimes(1);
      expect(mockedCaptureException).toHaveBeenCalledTimes(1);
    });
  });

  it('still logs and reports a genuine unhandled error', () => {
    const host = { getType: () => 'http' } as unknown as ArgumentsHost;

    filter.catch(new Error('database exploded'), host);

    expect(loggerError).toHaveBeenCalledTimes(1);
    expect(mockedCaptureException).toHaveBeenCalledTimes(1);
  });

  it('still logs and reports a 5xx HttpException', () => {
    const { status } = sentResponse(new InternalServerErrorException('boom'));

    expect(status).toBe(500);
    expect(loggerError).toHaveBeenCalledTimes(1);
    expect(mockedCaptureException).toHaveBeenCalledTimes(1);
  });

  it('keeps a coded 403 quiet and passes its code through', () => {
    const { status, body } = sentResponse(
      new ForbiddenException(codedErrorBody('CSRF_REJECTED', 'nope')),
    );

    expect(status).toBe(403);
    expect(body).toEqual({
      statusCode: 403,
      error: 'Forbidden',
      code: 'CSRF_REJECTED',
      message: 'nope',
    });
    expect(loggerError).not.toHaveBeenCalled();
    expect(mockedCaptureException).not.toHaveBeenCalled();
  });
});
