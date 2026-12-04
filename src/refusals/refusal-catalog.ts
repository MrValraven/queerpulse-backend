import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { codedErrorBody } from '../common/coded-error';

/**
 * The refusal catalog: every refusal a domain throws, declared once as a
 * machine `code` with its HTTP outcome and its English message.
 *
 * A domain keeps one table, `Record<code, RefusalSpec>`, beside its services
 * (`community-refusals.ts`, `forum-refusals.ts`, `governance-refusals.ts`) and
 * builds its throw function from it with `refusalFactory`. A call site then
 * names the code and nothing else:
 *
 *   throw communityRefusal('COMMUNITY_NOT_FOUND');
 *   throw governanceRefusal('GOVERNANCE_FINANCE_QUARTER_EXISTS', { quarter });
 *
 * The factory picks the Nest exception class from the spec's status, so a
 * spec that asserts `toThrow(NotFoundException)` keeps passing, and builds
 * the body with `codedErrorBody`, so the wire body is
 * `{ statusCode, error, code, message }` with the message byte for byte what
 * the table holds.
 *
 * Every table is also registered in `refusal-domains.ts`, which the emit CLI
 * reads to write the frontend's code unions
 * (`queerpulse/src/shared/refusals/refusalCodes.generated.ts`). A code added
 * to a table therefore fails the frontend typecheck until each complete
 * frontend map names a line for it.
 *
 * Codes are frozen wire values: rename one only together with the frontend.
 * New codes are SCREAMING_SNAKE and start with their domain
 * (`COMMUNITY_`, `FORUM_`, `GOVERNANCE_`). Codes that predate the catalog
 * keep their casing and are listed as `codedElsewhere` in the domain entry.
 */

/** The HTTP outcomes a refusal may have, each with its Nest exception class. */
export type RefusalStatus =
  | 'badRequest'
  | 'forbidden'
  | 'notFound'
  | 'conflict'
  | 'unprocessable'
  | 'tooManyRequests';

/**
 * One refusal: its outcome and its English message. A message that names a
 * value (a quarter, a limit) is a function of those values; every other
 * message is a fixed string.
 */
export interface RefusalSpec<Values = never> {
  status: RefusalStatus;
  message: string | ((values: Values) => string);
}

/** A refusal whose message never changes. */
export function fixedRefusal(
  status: RefusalStatus,
  message: string,
): RefusalSpec {
  return { status, message };
}

/** A refusal whose message names values the call site passes in. */
export function wordedRefusal<Values>(
  status: RefusalStatus,
  message: (values: Values) => string,
): RefusalSpec<Values> {
  return { status, message };
}

/**
 * The values a refusal's message needs: none for a fixed message, the
 * message function's argument for a worded one.
 */
export type RefusalValues<Spec> =
  Spec extends RefusalSpec<infer Values>
    ? [Values] extends [never]
      ? []
      : [values: Values]
    : never;

// A message function of any values is assignable to one of `never`, so every
// domain table (fixed and worded entries alike) fits this one shape.
type AnyRefusalTable = Readonly<Record<string, RefusalSpec<never>>>;

/** The exception carrying a coded body, of the class the status names. */
export function refusalException(
  status: RefusalStatus,
  code: string,
  message: string,
): HttpException {
  const body = codedErrorBody(code, message);
  switch (status) {
    case 'badRequest':
      return new BadRequestException(body);
    case 'forbidden':
      return new ForbiddenException(body);
    case 'notFound':
      return new NotFoundException(body);
    case 'conflict':
      return new ConflictException(body);
    case 'unprocessable':
      return new UnprocessableEntityException(body);
    case 'tooManyRequests':
      return new HttpException(body, HttpStatus.TOO_MANY_REQUESTS);
  }
}

/** The English message a spec produces for the given values. */
export function refusalMessage<Values>(
  spec: RefusalSpec<Values>,
  values: Values | undefined,
): string {
  return typeof spec.message === 'string'
    ? spec.message
    : spec.message(values as Values);
}

/**
 * The throw function for one domain's table. The returned function takes a
 * code from that table plus the message values the code's spec asks for,
 * and returns the exception to throw.
 */
export function refusalFactory<Table extends AnyRefusalTable>(
  table: Table,
): <Code extends keyof Table & string>(
  code: Code,
  ...values: RefusalValues<Table[Code]>
) => HttpException {
  return (code, ...values) => {
    const spec = table[code] as RefusalSpec<unknown>;
    const messageValues = (values as readonly unknown[])[0];
    return refusalException(
      spec.status,
      code,
      refusalMessage(spec, messageValues),
    );
  };
}

/**
 * One domain as the emit CLI sees it: the catalog's own table, plus the
 * codes the domain already threw before the catalog existed (thrown by
 * their own helpers, some with extra body fields), so the emitted union
 * covers every code the domain sends.
 */
export interface RefusalDomain {
  /** PascalCase name used for the emitted union, e.g. `Community`. */
  typeName: string;
  /** SCREAMING_SNAKE name used for the emitted list, e.g. `COMMUNITY`. */
  listName: string;
  table: AnyRefusalTable;
  codedElsewhere: readonly string[];
}

/** Every code a domain sends, catalog codes first, in declaration order. */
export function refusalCodesOf(domain: RefusalDomain): string[] {
  return [...Object.keys(domain.table), ...domain.codedElsewhere];
}
