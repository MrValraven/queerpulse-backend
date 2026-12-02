import {
  ArgumentsHost,
  BadRequestException,
  Catch,
  HttpException,
  Logger,
  PayloadTooLargeException,
} from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import * as Sentry from '@sentry/node';
import { STATUS_CODES } from 'node:http';
import type { Response } from 'express';
import { codedErrorBody, PLATFORM_ERROR_CODE } from './coded-error';
import { recordRequestFailure } from './request-failure-log';

/**
 * Global catch-all filter with two jobs:
 *
 *  1. Observability: a structured error log + optional Sentry capture for
 *     unhandled and 5xx errors.
 *  2. Error-envelope normalization: every `HttpException` thrown with a plain
 *     OBJECT body is serialized to the ONE documented error contract this API
 *     guarantees:
 *
 *       { statusCode: number, error: string, message: string | string[],
 *         code?: string, ...domainSpecificFields }
 *
 *     Nest's default handling passes an object response through to the wire
 *     verbatim, so a hand-rolled body like `{ unmet: [...] }` or
 *     `{ reason: 'invalid' }` would ship WITHOUT the `statusCode`/`error`/
 *     `message` envelope every string-thrown exception gets, which makes three
 *     different "error vocabularies" on the wire. This filter fills in those
 *     envelope fields for any object body that is missing them, so the frontend's
 *     `reasonFor`/`describeError` extraction (which reads `message`, and
 *     `code` for `PLATFORM_LOCKED`) always finds a `message`, while any
 *     domain-specific discriminator the frontend also reads (`code`, `unmet`,
 *     `reason`, `identities`) is preserved untouched.
 *
 * String-body exceptions (the common `throw new NotFoundException('…')`) and
 * non-HTTP exceptions (500s) already produce the canonical envelope via Nest's
 * default handling, so they are deferred to `super.catch` unchanged.
 *
 * WebSocket exceptions are handled by the gateway's own scoped filter (a more
 * specific filter always wins over this global one), so this only shapes HTTP.
 */
@Catch()
export class AllExceptionsFilter extends BaseExceptionFilter {
  private readonly logger = new Logger('UnhandledException');

  catch(rawException: unknown, host: ArgumentsHost): void {
    if (host.getType() !== 'http') {
      super.catch(rawException, host);
      return;
    }

    // Some sender mistakes arrive as plain errors with no `HttpException`
    // wrapper: body-parser's http-errors rejections (an oversized, malformed,
    // aborted or oddly encoded body) and Postgres 22P02 when a route hands a
    // malformed id or enum value to a query. Left alone, each would be logged
    // at error level and sent to Sentry as a 500. They are turned into the
    // equivalent coded 4xx `HttpException` here, so they take the same quiet
    // client-error path below: `recordRequestFailure` puts their code on the
    // warn-level request line and Sentry never sees them.
    const exception = clientHttpExceptionFor(rawException) ?? rawException;

    const isHttp = exception instanceof HttpException;
    const status = isHttp ? exception.getStatus() : 500;
    const responseBody = isHttp ? exception.getResponse() : undefined;
    if (isHttp) {
      recordRequestFailure(
        host.switchToHttp().getResponse<Response>(),
        exception,
      );
    }

    // A platform lockdown rejection (503, code PLATFORM_LOCKED) comes from a
    // deliberate operator action and stays quiet: while the switch is on,
    // every rejected request would otherwise log an error-level stack trace
    // and burn a Sentry event, which is exactly when the incident log needs
    // to stay readable. Do not "restore" this logging.
    const isLockdownRejection =
      isHttp &&
      status === 503 &&
      typeof responseBody === 'object' &&
      responseBody !== null &&
      (responseBody as { code?: unknown }).code === 'PLATFORM_LOCKED';

    if ((!isHttp || status >= 500) && !isLockdownRejection) {
      this.logger.error(
        exception instanceof Error
          ? (exception.stack ?? exception.message)
          : String(exception),
      );
      if (process.env.SENTRY_DSN) {
        Sentry.captureException(exception);
      }
    }

    // Only object-body HttpExceptions need normalizing; everything else already
    // ships the canonical envelope through Nest's default handling.
    if (
      isHttp &&
      typeof responseBody === 'object' &&
      responseBody !== null &&
      !Array.isArray(responseBody)
    ) {
      const response = host.switchToHttp().getResponse<Response>();
      response.status(status).json(normalizeErrorBody(status, responseBody));
      return;
    }

    super.catch(exception, host);
  }
}

/**
 * Fills in the canonical envelope fields (`statusCode`, `error`, `message`) on
 * a hand-rolled object error body without disturbing any field the thrower
 * (and the frontend) already relies on. Idempotent: a body that already carries
 * all three (e.g. the lockdown guard's `{ statusCode, error, code, message }`)
 * passes through unchanged.
 */
function normalizeErrorBody(
  status: number,
  body: object,
): Record<string, unknown> {
  const source = body as Record<string, unknown>;
  const reasonPhrase = STATUS_CODES[status] ?? 'Error';
  return {
    ...source,
    statusCode: status,
    error: typeof source.error === 'string' ? source.error : reasonPhrase,
    message:
      source.message === undefined || source.message === null
        ? reasonPhrase
        : source.message,
  };
}

/**
 * Machine codes for request bodies the parser refuses before any route runs
 * (body-parser 2 and raw-body, both `http-errors`). An oversized body keeps
 * `PLATFORM_ERROR_CODE.PAYLOAD_TOO_LARGE`. Every VALUE is a contract with the
 * frontend classifier (`shared/api/causeErrorKey.ts`).
 */
export const BODY_ERROR_CODE = {
  // 415 `encoding.unsupported`: a Content-Encoding the parser cannot inflate.
  BODY_UNSUPPORTED_ENCODING: 'BODY_UNSUPPORTED_ENCODING',
  // 415 `charset.unsupported`: a Content-Type charset the parser cannot decode.
  BODY_UNSUPPORTED_CHARSET: 'BODY_UNSUPPORTED_CHARSET',
  // 400 `request.aborted`: the client hung up before the body finished.
  BODY_ABORTED: 'BODY_ABORTED',
  // 400 `request.size.invalid`: fewer or more bytes than Content-Length.
  BODY_SIZE_MISMATCH: 'BODY_SIZE_MISMATCH',
  // 400 `entity.parse.failed`: the JSON (or urlencoded) text does not parse.
  BODY_MALFORMED: 'BODY_MALFORMED',
  // 400 `querystring.parse.rangeError`: urlencoded fields nested too deep.
  BODY_NESTED_TOO_DEEP: 'BODY_NESTED_TOO_DEEP',
  // 413 `parameters.too.many`: more urlencoded fields than the parser allows.
  BODY_TOO_MANY_PARAMETERS: 'BODY_TOO_MANY_PARAMETERS',
  // 400 with a zlib / brotli / zstd error code: a corrupt compressed body.
  BODY_DECOMPRESSION_FAILED: 'BODY_DECOMPRESSION_FAILED',
  // Any other 4xx body rejection (for example 403 `entity.verify.failed`).
  BODY_REJECTED: 'BODY_REJECTED',
} as const;

/**
 * Machine codes for a query that Postgres refused with SQLSTATE 22P02
 * (invalid_text_representation): the request carried a value that cannot be
 * read as the column's type. Same frontend contract as `BODY_ERROR_CODE`.
 */
export const QUERY_INPUT_ERROR_CODE = {
  // A uuid column met a value that is not a uuid (a malformed id in a path,
  // query string or body).
  ID_INVALID: 'ID_INVALID',
  // Any other type: an enum, integer, boolean or json column met a value it
  // cannot read.
  INPUT_FORMAT_INVALID: 'INPUT_FORMAT_INVALID',
} as const;

interface CodedClientError {
  code: string;
  message: string;
}

/**
 * The code and fixed English message for each body-parser `type` this API
 * names. The parser's own messages are left out on purpose: a JSON parse
 * failure quotes the start of the body back, which may hold anything the
 * sender typed.
 */
const BODY_ERROR_BY_PARSER_TYPE: ReadonlyMap<string, CodedClientError> =
  new Map([
    [
      'encoding.unsupported',
      {
        code: BODY_ERROR_CODE.BODY_UNSUPPORTED_ENCODING,
        message:
          'The request body uses a content encoding this server does not accept',
      },
    ],
    [
      'charset.unsupported',
      {
        code: BODY_ERROR_CODE.BODY_UNSUPPORTED_CHARSET,
        message:
          'The request body uses a character set this server does not accept',
      },
    ],
    [
      'request.aborted',
      {
        code: BODY_ERROR_CODE.BODY_ABORTED,
        message: 'The request was cut off before its body finished arriving',
      },
    ],
    [
      'request.size.invalid',
      {
        code: BODY_ERROR_CODE.BODY_SIZE_MISMATCH,
        message:
          'The request body length does not match its Content-Length header',
      },
    ],
    [
      'entity.parse.failed',
      {
        code: BODY_ERROR_CODE.BODY_MALFORMED,
        message: 'The request body is not valid JSON or form data',
      },
    ],
    [
      'querystring.parse.rangeError',
      {
        code: BODY_ERROR_CODE.BODY_NESTED_TOO_DEEP,
        message: 'The request body nests its fields deeper than allowed',
      },
    ],
    [
      'parameters.too.many',
      {
        code: BODY_ERROR_CODE.BODY_TOO_MANY_PARAMETERS,
        message: 'The request body has more fields than allowed',
      },
    ],
  ]);

const BODY_DECOMPRESSION_ERROR: CodedClientError = {
  code: BODY_ERROR_CODE.BODY_DECOMPRESSION_FAILED,
  message: 'The compressed request body is corrupt and could not be inflated',
};

// zlib (gzip, deflate) codes start with `Z_`, brotli decoder codes with
// `ERR__ERROR_`, zstd codes with `ZSTD_` or `ERR_ZSTD`.
const DECOMPRESSION_ERROR_CODE_PATTERN = /^(Z_|ERR__ERROR_|ZSTD_|ERR_ZSTD)/;

const POSTGRES_INVALID_TEXT_REPRESENTATION = '22P02';

// Postgres words a bad uuid as `invalid input syntax for type uuid: "<input>"`.
// Anchored to the start so an input that itself contains "type uuid" (inside
// an enum error, say) cannot match.
const POSTGRES_UUID_SYNTAX_MESSAGE_PATTERN =
  /^invalid input syntax for type uuid\b/;

interface ErrorShapeFields {
  status?: unknown;
  statusCode?: unknown;
  type?: unknown;
  expose?: unknown;
  code?: unknown;
  message?: unknown;
  driverError?: unknown;
}

/**
 * The coded 4xx `HttpException` that stands for a plain (non-`HttpException`)
 * error caused by the sender, or null when `error` is anything else and keeps
 * the unhandled-error path.
 */
function clientHttpExceptionFor(error: unknown): HttpException | null {
  if (typeof error !== 'object' || error === null) return null;
  if (error instanceof HttpException) return null;
  const fields = error as ErrorShapeFields;

  if (isInvalidTextRepresentationError(fields)) {
    return invalidTextRepresentationException(fields);
  }

  const status = clientErrorStatusOf(fields);
  const parserType = typeof fields.type === 'string' ? fields.type : null;

  const knownBodyError =
    status === null || parserType === null
      ? undefined
      : BODY_ERROR_BY_PARSER_TYPE.get(parserType);
  if (status !== null && knownBodyError) {
    return new HttpException(
      codedErrorBody(knownBodyError.code, knownBodyError.message),
      status,
    );
  }

  if (isBodyTooLargeError(fields)) {
    const originalMessage =
      typeof fields.message === 'string' ? fields.message : '';
    return new PayloadTooLargeException(
      codedErrorBody(
        PLATFORM_ERROR_CODE.PAYLOAD_TOO_LARGE,
        originalMessage || 'Payload Too Large',
      ),
    );
  }

  const isParserError = parserType !== null || fields.expose === true;
  if (status === null || !isParserError) return null;

  if (
    typeof fields.code === 'string' &&
    DECOMPRESSION_ERROR_CODE_PATTERN.test(fields.code)
  ) {
    return new HttpException(
      codedErrorBody(
        BODY_DECOMPRESSION_ERROR.code,
        BODY_DECOMPRESSION_ERROR.message,
      ),
      status,
    );
  }

  // The parser `type` is a fixed library (or verify callback) string and
  // never request content, so it is safe to name in the message, which is
  // also what lands on the request log line for an unmapped kind.
  const rejectedMessage = parserType
    ? `The request body was rejected by the parser (${parserType})`
    : 'The request body was rejected by the parser';
  return new HttpException(
    codedErrorBody(BODY_ERROR_CODE.BODY_REJECTED, rejectedMessage),
    status,
  );
}

/**
 * The 4xx status an http-errors error carries on `status` or `statusCode`, or
 * null when it carries none or a 5xx one (body-parser's 500
 * `stream.not.readable` and `stream.encoding.set` are server faults and keep
 * the error path).
 */
function clientErrorStatusOf(fields: ErrorShapeFields): number | null {
  const candidate =
    typeof fields.status === 'number' ? fields.status : fields.statusCode;
  if (typeof candidate !== 'number' || !Number.isInteger(candidate)) {
    return null;
  }
  return candidate >= 400 && candidate < 500 ? candidate : null;
}

/**
 * Whether `fields` is body-parser / raw-body's "request entity too large"
 * rejection. These are `http-errors` instances, so they carry `status` and
 * `statusCode` (413) and `type: 'entity.too.large'`; any one of the three is
 * enough, since the shape is all that is shared with the library. A 413 with
 * another known `type` (`parameters.too.many`) is matched earlier by its type.
 */
function isBodyTooLargeError(fields: ErrorShapeFields): boolean {
  return (
    fields.status === 413 ||
    fields.statusCode === 413 ||
    fields.type === 'entity.too.large'
  );
}

/**
 * Whether the error is Postgres SQLSTATE 22P02. TypeORM's `QueryFailedError`
 * copies the driver error's fields onto itself, so `code` is usually on the
 * error; `driverError.code` covers a wrapper that only keeps the original.
 */
function isInvalidTextRepresentationError(fields: ErrorShapeFields): boolean {
  if (fields.code === POSTGRES_INVALID_TEXT_REPRESENTATION) return true;
  const driverError = fields.driverError;
  return (
    typeof driverError === 'object' &&
    driverError !== null &&
    (driverError as { code?: unknown }).code ===
      POSTGRES_INVALID_TEXT_REPRESENTATION
  );
}

/**
 * The 400 for a 22P02. The Postgres message quotes the offending input, so it
 * is only read to tell a uuid from other types and never sent or recorded.
 */
function invalidTextRepresentationException(
  fields: ErrorShapeFields,
): BadRequestException {
  const driverError =
    typeof fields.driverError === 'object' && fields.driverError !== null
      ? (fields.driverError as { message?: unknown })
      : {};
  const postgresMessage =
    typeof driverError.message === 'string'
      ? driverError.message
      : typeof fields.message === 'string'
        ? fields.message
        : '';
  const isUuidInput = POSTGRES_UUID_SYNTAX_MESSAGE_PATTERN.test(
    postgresMessage.replace(/^error: /, ''),
  );
  return new BadRequestException(
    isUuidInput
      ? codedErrorBody(
          QUERY_INPUT_ERROR_CODE.ID_INVALID,
          'An id in this request is not a valid id',
        )
      : codedErrorBody(
          QUERY_INPUT_ERROR_CODE.INPUT_FORMAT_INVALID,
          'A value in this request is not in the format its field expects',
        ),
  );
}
