import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { COMMUNITY_REFUSALS } from '../communities/community-refusals';
import { FORUM_REFUSALS } from '../forum/forum-refusals';
import { GOVERNANCE_REFUSALS } from '../governance/governance-refusals';
import {
  type RefusalDomain,
  type RefusalStatus,
  fixedRefusal,
  refusalCodesOf,
  refusalException,
  refusalFactory,
  wordedRefusal,
} from './refusal-catalog';
import { REFUSAL_DOMAINS, duplicateRefusalCodes } from './refusal-domains';

const STATUS_CLASSES: Record<
  Exclude<RefusalStatus, 'tooManyRequests'>,
  new (...args: never[]) => HttpException
> = {
  badRequest: BadRequestException,
  forbidden: ForbiddenException,
  notFound: NotFoundException,
  conflict: ConflictException,
  unprocessable: UnprocessableEntityException,
};

const STATUS_CODES: Record<RefusalStatus, number> = {
  badRequest: 400,
  forbidden: 403,
  notFound: 404,
  conflict: 409,
  unprocessable: 422,
  tooManyRequests: 429,
};

describe('refusalException', () => {
  it.each(Object.entries(STATUS_CLASSES))(
    'builds a %s as its Nest class with a coded body',
    (status, exceptionClass) => {
      const exception = refusalException(
        status as RefusalStatus,
        'SAMPLE_CODE',
        'Sample message',
      );
      expect(exception).toBeInstanceOf(exceptionClass);
      expect(exception.getStatus()).toBe(STATUS_CODES[status as RefusalStatus]);
      expect(exception.getResponse()).toEqual({
        code: 'SAMPLE_CODE',
        message: 'Sample message',
      });
      expect(exception.message).toBe('Sample message');
    },
  );

  it('builds a 429 as a plain HttpException with a coded body', () => {
    const exception = refusalException(
      'tooManyRequests',
      'SAMPLE_LIMIT',
      'Slow down',
    );
    expect(exception.getStatus()).toBe(429);
    expect(exception.getResponse()).toEqual({
      code: 'SAMPLE_LIMIT',
      message: 'Slow down',
    });
  });
});

describe('refusalFactory', () => {
  const sampleRefusal = refusalFactory({
    SAMPLE_GONE: fixedRefusal('notFound', 'Sample not found'),
    SAMPLE_FULL: wordedRefusal(
      'conflict',
      (values: { maxEntries: number }) =>
        `A shelf holds at most ${values.maxEntries} entries`,
    ),
  });

  it('throws a fixed refusal by its code alone', () => {
    const exception = sampleRefusal('SAMPLE_GONE');
    expect(exception).toBeInstanceOf(NotFoundException);
    expect(exception.getResponse()).toEqual({
      code: 'SAMPLE_GONE',
      message: 'Sample not found',
    });
  });

  it('renders a worded refusal from the values the call site passes', () => {
    const exception = sampleRefusal('SAMPLE_FULL', { maxEntries: 12 });
    expect(exception).toBeInstanceOf(ConflictException);
    expect(exception.getResponse()).toEqual({
      code: 'SAMPLE_FULL',
      message: 'A shelf holds at most 12 entries',
    });
  });
});

describe('the domain tables', () => {
  const TABLES = [
    ['COMMUNITY_', COMMUNITY_REFUSALS],
    ['FORUM_', FORUM_REFUSALS],
    ['GOVERNANCE_', GOVERNANCE_REFUSALS],
  ] as const;

  it.each(TABLES)(
    'names every %s code in SCREAMING_SNAKE with its domain prefix',
    (prefix, table) => {
      for (const code of Object.keys(table)) {
        expect(code).toMatch(/^[A-Z][A-Z0-9_]*$/);
        expect(code.startsWith(prefix)).toBe(true);
      }
    },
  );

  it.each(TABLES)(
    'gives every %s refusal a status and a message',
    (_prefix, table) => {
      for (const spec of Object.values(table)) {
        expect(Object.keys(STATUS_CODES)).toContain(spec.status);
        if (typeof spec.message === 'string') {
          expect(spec.message.trim().length).toBeGreaterThan(0);
        }
      }
    },
  );

  it('keeps the messages the frontend once matched as sentences', () => {
    const communityMessage = (code: keyof typeof COMMUNITY_REFUSALS) =>
      COMMUNITY_REFUSALS[code].message;
    expect(communityMessage('COMMUNITY_NOT_FOUND')).toBe('Community not found');
    expect(communityMessage('COMMUNITY_STAFF_ROLE_REQUIRED')).toBe(
      'Only the community owner, a co-owner or a moderator can do that',
    );
    expect(communityMessage('COMMUNITY_ARCHIVED')).toBe(
      'This community has been archived. It is read-only.',
    );
    expect(FORUM_REFUSALS.FORUM_THREAD_LOCKED.message).toBe(
      'This thread is locked',
    );
    expect(GOVERNANCE_REFUSALS.GOVERNANCE_VOTING_CLOSED.message).toBe(
      'Voting is closed for this proposal',
    );
  });
});

describe('refusal domains', () => {
  it('declares no code twice across every domain', () => {
    expect(duplicateRefusalCodes()).toEqual([]);
  });

  it('finds a code two domains share', () => {
    const domains: RefusalDomain[] = [
      {
        typeName: 'First',
        listName: 'FIRST',
        table: { SHARED_CODE: fixedRefusal('notFound', 'Gone') },
        codedElsewhere: [],
      },
      {
        typeName: 'Second',
        listName: 'SECOND',
        table: {},
        codedElsewhere: ['SHARED_CODE'],
      },
    ];
    expect(duplicateRefusalCodes(domains)).toEqual(['SHARED_CODE']);
  });

  it('lists catalog codes first, then the codes thrown elsewhere', () => {
    const community = REFUSAL_DOMAINS.find(
      (domain) => domain.typeName === 'Community',
    );
    if (!community) throw new Error('the Community domain is not registered');
    const codes = refusalCodesOf(community);
    expect(codes.slice(0, Object.keys(COMMUNITY_REFUSALS).length)).toEqual(
      Object.keys(COMMUNITY_REFUSALS),
    );
    expect(codes).toContain('COMMUNITY_FROZEN');
    expect(codes).toContain('BANNED_FROM_COMMUNITY');
  });
});
