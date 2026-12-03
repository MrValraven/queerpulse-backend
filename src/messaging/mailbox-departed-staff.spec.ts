import { ForbiddenException } from '@nestjs/common';
import { IdentityKind } from '../identities/entities/identity.entity';
import { ConversationsService } from './conversations.service';
import { ConversationParticipant } from './entities/conversation-participant.entity';
import { ConversationKind } from './entities/conversation.entity';
import {
  departedStaffSeatPredicate,
  describeDirectThreadSeats,
  DirectThreadSeats,
  isDepartedStaffSeat,
  isSeatExcludedFromMailbox,
  mailboxIdentityBlockKey,
  MailboxIdentityBlockKeys,
  NO_MAILBOX_IDENTITY_BLOCKS,
  seatExcludedFromMailboxPredicate,
} from './mailbox-seats';
import { MessagesService } from './messages.service';
import { MessagingCoreService } from './messaging-core.service';

/**
 * Task 14a: a staff member who leaves a business keeps their seat row in
 * every thread of its mailbox, with `leftAt` stamped, and that seat has no
 * access at all: every read and write refuses it. ENG-768: that refusal
 * carries `IDENTITY_NOT_STAFF`, whether or not a block also stands, while a
 * seat out of the thread for a block alone (staff blocked with the customer,
 * a customer who blocked the business) keeps the plain answer a
 * non-participant gets. A member who left a group keeps reading its history
 * up to the moment they left, as before.
 *
 * `requireParticipant` runs against a fixture. The stand-in participant
 * repository understands only the exclusion clause built by
 * `seatExcludedFromMailboxPredicate` (Task 14) and the departure clause
 * built by `departedStaffSeatPredicate` (ENG-768), throws on any other, and
 * answers each through its in-memory twin (`isSeatExcludedFromMailbox`,
 * `isDepartedStaffSeat`), limited to direct, non-official threads as the
 * SQL is, so the fixture follows the shared rules.
 */

const MAILBOX_THREAD = 'mailbox-thread';
const GROUP_THREAD = 'group-thread';
const PERSON_BLOCK_THREAD = 'person-block-thread';
const IDENTITY_BLOCK_THREAD = 'identity-block-thread';

const CUSTOMER = 'customer-user';
const DEPARTED_STAFF = 'departed-staff-user';
const COLLEAGUE = 'colleague-user';
const GROUP_LEAVER = 'group-leaver-user';
const GROUP_MEMBER = 'group-member-user';
const PERSON_BLOCK_CUSTOMER = 'person-block-customer-user';
const BLOCKED_STAFF = 'blocked-staff-user';
const DEPARTED_BLOCKED_STAFF = 'departed-blocked-staff-user';
const BLOCKING_CUSTOMER = 'blocking-customer-user';
const BLOCKED_BUSINESS_STAFF = 'blocked-business-staff-user';
const DEPARTED_BLOCKED_BUSINESS_STAFF = 'departed-blocked-business-staff-user';

const CUSTOMER_IDENTITY = 'customer-identity';
const MAILBOX_IDENTITY = 'mailbox-identity';
const GROUP_LEAVER_IDENTITY = 'group-leaver-identity';
const GROUP_MEMBER_IDENTITY = 'group-member-identity';
const PERSON_BLOCK_CUSTOMER_IDENTITY = 'person-block-customer-identity';
const BLOCKING_CUSTOMER_IDENTITY = 'blocking-customer-identity';
const BLOCKED_BUSINESS_IDENTITY = 'blocked-business-identity';

const LEFT_AT = new Date('2026-09-20T12:00:00.000Z');

const identityKindById = new Map<string, IdentityKind>([
  [CUSTOMER_IDENTITY, IdentityKind.Profile],
  [MAILBOX_IDENTITY, IdentityKind.Listing],
  [GROUP_LEAVER_IDENTITY, IdentityKind.Profile],
  [GROUP_MEMBER_IDENTITY, IdentityKind.Profile],
  [PERSON_BLOCK_CUSTOMER_IDENTITY, IdentityKind.Profile],
  [BLOCKING_CUSTOMER_IDENTITY, IdentityKind.Profile],
  [BLOCKED_BUSINESS_IDENTITY, IdentityKind.Listing],
]);

const conversationKindById = new Map<string, ConversationKind>([
  [MAILBOX_THREAD, ConversationKind.Direct],
  [GROUP_THREAD, ConversationKind.Group],
  [PERSON_BLOCK_THREAD, ConversationKind.Direct],
  [IDENTITY_BLOCK_THREAD, ConversationKind.Direct],
]);

const EXPECTED_EXCLUSION_CLAUSE = seatExcludedFromMailboxPredicate(
  'seat.conversation_id',
  'seat.user_id',
);

const EXPECTED_DEPARTED_CLAUSE = departedStaffSeatPredicate(
  'seat.conversation_id',
  'seat.user_id',
);

/** The blocks that stand in a fixture: person blocks as blocker and
 *  blocked user ids, and identity blocks keyed by `mailboxIdentityBlockKey`. */
interface FixtureBlocks {
  personBlocks: ReadonlyArray<readonly [string, string]>;
  identityBlockKeys: MailboxIdentityBlockKeys;
}

const NO_BLOCKS: FixtureBlocks = {
  personBlocks: [],
  identityBlockKeys: NO_MAILBOX_IDENTITY_BLOCKS,
};

/**
 * ENG-768: the block fixture. In the person block thread the customer and
 * one live staff member blocked each other, and so did the customer and a
 * departed staff member. In the identity block thread the customer blocked
 * the whole business, which a live and a departed staff member both speak
 * for.
 */
const BLOCKS: FixtureBlocks = {
  personBlocks: [
    [PERSON_BLOCK_CUSTOMER, BLOCKED_STAFF],
    [DEPARTED_BLOCKED_STAFF, PERSON_BLOCK_CUSTOMER],
  ],
  identityBlockKeys: new Set([
    mailboxIdentityBlockKey(BLOCKING_CUSTOMER, BLOCKED_BUSINESS_IDENTITY),
  ]),
};

const DEPARTED_STAFF_REFUSAL_BODY = {
  statusCode: 403,
  error: 'Forbidden',
  message: 'You are no longer staff of this mailbox',
  code: 'IDENTITY_NOT_STAFF',
};

function fixtureSeat(
  conversationId: string,
  userId: string,
  identityId: string,
  leftAt: Date | null = null,
): ConversationParticipant {
  return {
    id: `${conversationId}:${userId}`,
    conversationId,
    userId,
    identityId,
    leftAt,
    clearedAt: null,
  } as unknown as ConversationParticipant;
}

/** The seats of both threads. `leftAt` is read at query time, so a test can
 *  seat a departed staff member again between two calls. */
function buildSeats(): ConversationParticipant[] {
  return [
    fixtureSeat(MAILBOX_THREAD, CUSTOMER, CUSTOMER_IDENTITY),
    fixtureSeat(MAILBOX_THREAD, DEPARTED_STAFF, MAILBOX_IDENTITY, LEFT_AT),
    fixtureSeat(MAILBOX_THREAD, COLLEAGUE, MAILBOX_IDENTITY),
    fixtureSeat(GROUP_THREAD, GROUP_LEAVER, GROUP_LEAVER_IDENTITY, LEFT_AT),
    fixtureSeat(GROUP_THREAD, GROUP_MEMBER, GROUP_MEMBER_IDENTITY),
    fixtureSeat(
      PERSON_BLOCK_THREAD,
      PERSON_BLOCK_CUSTOMER,
      PERSON_BLOCK_CUSTOMER_IDENTITY,
    ),
    fixtureSeat(PERSON_BLOCK_THREAD, BLOCKED_STAFF, MAILBOX_IDENTITY),
    fixtureSeat(
      PERSON_BLOCK_THREAD,
      DEPARTED_BLOCKED_STAFF,
      MAILBOX_IDENTITY,
      LEFT_AT,
    ),
    fixtureSeat(
      IDENTITY_BLOCK_THREAD,
      BLOCKING_CUSTOMER,
      BLOCKING_CUSTOMER_IDENTITY,
    ),
    fixtureSeat(
      IDENTITY_BLOCK_THREAD,
      BLOCKED_BUSINESS_STAFF,
      BLOCKED_BUSINESS_IDENTITY,
    ),
    fixtureSeat(
      IDENTITY_BLOCK_THREAD,
      DEPARTED_BLOCKED_BUSINESS_STAFF,
      BLOCKED_BUSINESS_IDENTITY,
      LEFT_AT,
    ),
  ];
}

/** `ownSeat`'s thread described from it, or null for a group thread, which
 *  neither SQL rule ever matches. */
function describeOwnThread(
  seats: ReadonlyArray<ConversationParticipant>,
  ownSeat: ConversationParticipant,
): DirectThreadSeats | null {
  if (
    conversationKindById.get(ownSeat.conversationId) === ConversationKind.Group
  ) {
    return null;
  }
  return describeDirectThreadSeats(
    ownSeat.identityId,
    seats.filter(
      (seat) =>
        seat.conversationId === ownSeat.conversationId && seat !== ownSeat,
    ),
    identityKindById,
  );
}

function blockedEitherWayWith(
  blocks: FixtureBlocks,
  userId: string,
): Set<string> {
  const blockedUserIds = new Set<string>();
  for (const [blockerUserId, blockedUserId] of blocks.personBlocks) {
    if (blockerUserId === userId) {
      blockedUserIds.add(blockedUserId);
    }
    if (blockedUserId === userId) {
      blockedUserIds.add(blockerUserId);
    }
  }
  return blockedUserIds;
}

function answerSeatClause(
  seats: ReadonlyArray<ConversationParticipant>,
  ownSeat: ConversationParticipant,
  clause: string,
  blocks: FixtureBlocks,
): boolean {
  const ownThread = describeOwnThread(seats, ownSeat);
  if (!ownThread) {
    return false;
  }
  if (clause === EXPECTED_DEPARTED_CLAUSE) {
    return isDepartedStaffSeat(ownSeat, ownThread);
  }
  return isSeatExcludedFromMailbox(
    ownSeat,
    ownThread,
    blockedEitherWayWith(blocks, ownSeat.userId),
    blocks.identityBlockKeys,
  );
}

interface SeatQueryStandIn {
  where: jest.Mock;
  andWhere: jest.Mock;
  getExists: jest.Mock;
}

function buildParticipantsFixture(
  seats: ConversationParticipant[],
  blocks: FixtureBlocks,
) {
  const recordedClauses: string[] = [];
  return {
    recordedClauses,
    findOne: jest.fn(
      ({ where }: { where: { conversationId: string; userId: string } }) =>
        Promise.resolve(
          seats.find(
            (seat) =>
              seat.conversationId === where.conversationId &&
              seat.userId === where.userId,
          ) ?? null,
        ),
    ),
    createQueryBuilder: jest.fn(() => {
      let seatId: string | undefined;
      const clauses: string[] = [];
      const query: SeatQueryStandIn = {
        where: jest.fn((clause: string, parameters?: { seatId?: string }) => {
          if (clause !== 'seat.id = :seatId') {
            throw new Error(`Unrecognised seat clause: ${clause}`);
          }
          seatId = parameters?.seatId;
          return query;
        }),
        andWhere: jest.fn((clause: string) => {
          if (
            clause !== EXPECTED_EXCLUSION_CLAUSE &&
            clause !== EXPECTED_DEPARTED_CLAUSE
          ) {
            throw new Error(`Unrecognised seat clause: ${clause}`);
          }
          clauses.push(clause);
          recordedClauses.push(clause);
          return query;
        }),
        getExists: jest.fn(() => {
          const ownSeat = seats.find((seat) => seat.id === seatId);
          const onlyClause = clauses.length === 1 ? clauses[0] : undefined;
          return Promise.resolve(
            Boolean(ownSeat) &&
              onlyClause !== undefined &&
              answerSeatClause(seats, ownSeat!, onlyClause, blocks),
          );
        }),
      };
      return query;
    }),
  };
}

function buildCore(
  seats: ConversationParticipant[],
  blocks: FixtureBlocks = NO_BLOCKS,
) {
  const participants = buildParticipantsFixture(seats, blocks);
  const conversations = {
    exist: jest.fn(
      ({ where }: { where: { id: string; kind: ConversationKind } }) =>
        Promise.resolve(conversationKindById.get(where.id) === where.kind),
    ),
  };
  const core = Object.assign(Object.create(MessagingCoreService.prototype), {
    participants,
    conversations,
  }) as MessagingCoreService;
  return { core, participants };
}

/** The refusal a call ends with, for a test that reads its body. */
async function refusalOf(call: Promise<unknown>): Promise<ForbiddenException> {
  const refusal = await call.then(
    () => {
      throw new Error('the call was expected to be refused');
    },
    (error: unknown) => error,
  );
  expect(refusal).toBeInstanceOf(ForbiddenException);
  return refusal as ForbiddenException;
}

/** The body Nest sends for the plain refusal an unknown caller gets. */
const PLAIN_REFUSAL_BODY = new ForbiddenException(
  'You are not a participant',
).getResponse();

const STOP_AFTER_GATE = 'the read passed the participant gate';

/** A message query that records its clauses and stops at its first read,
 *  so a test can see which ceiling the history read applies. */
function recordingMessageQuery(clauses: string[]): unknown {
  const query: unknown = new Proxy(
    {},
    {
      get(_target, property) {
        if (property === 'then') {
          return undefined;
        }
        if (typeof property === 'string' && property.startsWith('get')) {
          return () => Promise.reject(new Error(STOP_AFTER_GATE));
        }
        return (clause?: unknown) => {
          if (property === 'andWhere' && typeof clause === 'string') {
            clauses.push(clause);
          }
          return query;
        };
      },
    },
  );
  return query;
}

function buildMessagesService(
  core: MessagingCoreService,
  conversationKind: ConversationKind,
) {
  const messageClauses: string[] = [];
  const service = Object.assign(Object.create(MessagesService.prototype), {
    core,
    conversations: {
      findOne: jest.fn().mockResolvedValue({ kind: conversationKind }),
    },
    messages: {
      createQueryBuilder: jest.fn(() => recordingMessageQuery(messageClauses)),
    },
    blockFilter: { excludeBlocked: jest.fn() },
  }) as MessagesService;
  return { service, messageClauses };
}

describe('Task 14a: every read and write refuses a departed staff seat', () => {
  it('refuses the departed staff member with IDENTITY_NOT_STAFF (ENG-768)', async () => {
    const { core } = buildCore(buildSeats());

    const refusal = await refusalOf(
      core.requireParticipant(MAILBOX_THREAD, DEPARTED_STAFF),
    );

    expect(refusal.getResponse()).toEqual(DEPARTED_STAFF_REFUSAL_BODY);
  });

  it('keeps the plain uncoded refusal for a caller with no seat at all', async () => {
    const { core } = buildCore(buildSeats());

    const refusal = await refusalOf(
      core.requireParticipant(MAILBOX_THREAD, 'stranger-user'),
    );

    expect(refusal.getResponse()).toEqual(PLAIN_REFUSAL_BODY);
    expect(refusal.getResponse()).not.toHaveProperty('code');
  });

  it('keeps the live colleague and the customer', async () => {
    const { core } = buildCore(buildSeats());

    await expect(
      core.requireParticipant(MAILBOX_THREAD, COLLEAGUE),
    ).resolves.toMatchObject({ userId: COLLEAGUE });
    await expect(
      core.requireParticipant(MAILBOX_THREAD, CUSTOMER),
    ).resolves.toMatchObject({ userId: CUSTOMER });
  });

  it('keeps the group leaver on their row, leftAt and all', async () => {
    const { core } = buildCore(buildSeats());

    await expect(
      core.requireParticipant(GROUP_THREAD, GROUP_LEAVER),
    ).resolves.toMatchObject({ userId: GROUP_LEAVER, leftAt: LEFT_AT });
  });

  it('refuses every write too, with the same coded answer', async () => {
    const { core } = buildCore(buildSeats());

    const refusal = await refusalOf(
      core.requireActiveParticipant(MAILBOX_THREAD, DEPARTED_STAFF),
    );

    expect(refusal.getResponse()).toEqual(DEPARTED_STAFF_REFUSAL_BODY);
  });

  it('still refuses a group leaver write with GROUP_MEMBERSHIP_ENDED', async () => {
    const { core } = buildCore(buildSeats());

    const refusal = await refusalOf(
      core.requireActiveParticipant(GROUP_THREAD, GROUP_LEAVER),
    );

    expect(refusal.getResponse()).toMatchObject({
      code: 'GROUP_MEMBERSHIP_ENDED',
    });
  });

  it('asks the database through the one shared exclusion rule', async () => {
    const { core, participants } = buildCore(buildSeats());

    await core.requireParticipant(MAILBOX_THREAD, COLLEAGUE);

    expect(participants.recordedClauses).toEqual([EXPECTED_EXCLUSION_CLAUSE]);
  });

  it('asks the shared departure rule only for a stamped seat already out of the thread', async () => {
    const { core, participants } = buildCore(buildSeats(), BLOCKS);

    await refusalOf(core.requireParticipant(MAILBOX_THREAD, DEPARTED_STAFF));
    expect(participants.recordedClauses).toEqual([
      EXPECTED_EXCLUSION_CLAUSE,
      EXPECTED_DEPARTED_CLAUSE,
    ]);

    participants.recordedClauses.length = 0;
    await refusalOf(
      core.requireParticipant(PERSON_BLOCK_THREAD, BLOCKED_STAFF),
    );
    expect(participants.recordedClauses).toEqual([EXPECTED_EXCLUSION_CLAUSE]);

    participants.recordedClauses.length = 0;
    await core.requireParticipant(GROUP_THREAD, GROUP_LEAVER);
    expect(participants.recordedClauses).toEqual([EXPECTED_EXCLUSION_CLAUSE]);
  });

  it('refuses getConversation to the departed staff member', async () => {
    const { core } = buildCore(buildSeats());
    const conversations = Object.assign(
      Object.create(ConversationsService.prototype),
      { core },
    ) as ConversationsService;

    const refusal = await refusalOf(
      conversations.getConversation(MAILBOX_THREAD, DEPARTED_STAFF),
    );

    expect(refusal.getResponse()).toEqual(DEPARTED_STAFF_REFUSAL_BODY);
  });

  it('refuses getMessages to the departed staff member, before any history is read', async () => {
    const { core } = buildCore(buildSeats());
    const { service, messageClauses } = buildMessagesService(
      core,
      ConversationKind.Direct,
    );

    const refusal = await refusalOf(
      service.getMessages(MAILBOX_THREAD, DEPARTED_STAFF, {}),
    );

    expect(refusal.getResponse()).toEqual(DEPARTED_STAFF_REFUSAL_BODY);
    expect(messageClauses).toEqual([]);
  });

  it('still serves the group leaver their history, ceilinged at the moment they left', async () => {
    const { core } = buildCore(buildSeats());
    const { service, messageClauses } = buildMessagesService(
      core,
      ConversationKind.Group,
    );

    await expect(
      service.getMessages(GROUP_THREAD, GROUP_LEAVER, {}),
    ).rejects.toThrow(STOP_AFTER_GATE);
    expect(messageClauses).toContain('m.created_at <= :leftAt');
  });

  it('restores access once the staff member is seated again', async () => {
    const seats = buildSeats();
    const { core } = buildCore(seats);
    const departedSeat = seats.find((seat) => seat.userId === DEPARTED_STAFF)!;

    await expect(
      core.requireParticipant(MAILBOX_THREAD, DEPARTED_STAFF),
    ).rejects.toThrow(ForbiddenException);
    departedSeat.leftAt = null;
    await expect(
      core.requireParticipant(MAILBOX_THREAD, DEPARTED_STAFF),
    ).resolves.toMatchObject({ userId: DEPARTED_STAFF });
  });
});

describe('ENG-768: the departure decides the answer ahead of any block', () => {
  it.each([
    ['blocked with the customer', PERSON_BLOCK_THREAD, DEPARTED_BLOCKED_STAFF],
    [
      'of a business the customer blocked',
      IDENTITY_BLOCK_THREAD,
      DEPARTED_BLOCKED_BUSINESS_STAFF,
    ],
  ])(
    'answers a departed staff member %s with IDENTITY_NOT_STAFF on reads and writes',
    async (_situation, conversationId, userId) => {
      const { core } = buildCore(buildSeats(), BLOCKS);

      const readRefusal = await refusalOf(
        core.requireParticipant(conversationId, userId),
      );
      const writeRefusal = await refusalOf(
        core.requireActiveParticipant(conversationId, userId),
      );

      expect(readRefusal.getResponse()).toEqual(DEPARTED_STAFF_REFUSAL_BODY);
      expect(writeRefusal.getResponse()).toEqual(DEPARTED_STAFF_REFUSAL_BODY);
    },
  );

  it.each([
    [
      'a live staff member blocked with the customer',
      PERSON_BLOCK_THREAD,
      BLOCKED_STAFF,
    ],
    [
      'a live staff member of a business the customer blocked',
      IDENTITY_BLOCK_THREAD,
      BLOCKED_BUSINESS_STAFF,
    ],
    [
      'the customer who blocked the business',
      IDENTITY_BLOCK_THREAD,
      BLOCKING_CUSTOMER,
    ],
  ])(
    'answers %s exactly as it answers an unknown caller',
    async (_situation, conversationId, userId) => {
      const { core } = buildCore(buildSeats(), BLOCKS);

      const readRefusal = await refusalOf(
        core.requireParticipant(conversationId, userId),
      );
      const writeRefusal = await refusalOf(
        core.requireActiveParticipant(conversationId, userId),
      );
      const unknownRefusal = await refusalOf(
        core.requireParticipant(conversationId, 'stranger-user'),
      );

      expect(readRefusal.getResponse()).toEqual(PLAIN_REFUSAL_BODY);
      expect(writeRefusal.getResponse()).toEqual(PLAIN_REFUSAL_BODY);
      expect(unknownRefusal.getResponse()).toEqual(PLAIN_REFUSAL_BODY);
    },
  );

  it('keeps the customer of a person block on their row', async () => {
    const { core } = buildCore(buildSeats(), BLOCKS);

    await expect(
      core.requireParticipant(PERSON_BLOCK_THREAD, PERSON_BLOCK_CUSTOMER),
    ).resolves.toMatchObject({ userId: PERSON_BLOCK_CUSTOMER });
  });
});
